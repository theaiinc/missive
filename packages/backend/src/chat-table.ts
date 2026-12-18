import { strFromU8, unzipSync } from "fflate";
import { Parser } from "htmlparser2";

/**
 * A spreadsheet attached in the AI chat, as rows, so drafts can be made from
 * every row (the text the model reads is cut when the file is long).
 */
export interface ChatTable {
  columns: string[];
  rows: string[][];
}

export const MAX_TABLE_ROWS = 500;
const MAX_CELL_CHARS = 10_000;
const MAX_COLUMNS = 50;

/** The first sheet of an Excel file, or a CSV/TSV file, as a table; null for anything else or an empty sheet. */
export function readTable(name: string, content: Buffer): ChatTable | null {
  const ext = name.split(".").pop()!.toLowerCase();
  let grid: string[][];
  if (ext === "csv") grid = parseDelimited(content.toString("utf8"), ",");
  else if (ext === "tsv") grid = parseDelimited(content.toString("utf8"), "\t");
  else if (ext === "xlsx") grid = readXlsx(content);
  else return null;
  return toTable(grid);
}

function toTable(grid: string[][]): ChatTable | null {
  const filled = grid.filter((row) => row.some((cell) => cell.trim()));
  const header = filled[0];
  if (!header || filled.length < 2) return null;
  const width = Math.min(MAX_COLUMNS, Math.max(...filled.map((r) => r.length)));
  const columns = Array.from({ length: width }, (_, i) => header[i]?.trim() || `Column ${i + 1}`);
  const rows = filled
    .slice(1, MAX_TABLE_ROWS + 1)
    .map((row) => Array.from({ length: width }, (_, i) => (row[i] ?? "").slice(0, MAX_CELL_CHARS)));
  return { columns, rows };
}

/** RFC 4180: quoted fields may hold the delimiter, quotes ("") and line breaks. */
export function parseDelimited(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const src = text.replace(/^﻿/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === delimiter) { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

/** Each element's text and attributes, in order, from an XML part of the workbook. */
function walk(xml: string, on: { open?: (name: string, attrs: Record<string, string>) => void; text?: (text: string) => void; close?: (name: string) => void }) {
  const parser = new Parser(
    {
      onopentag: (name, attrs) => on.open?.(name.replace(/^.*:/, ""), attrs),
      ontext: (text) => on.text?.(text),
      onclosetag: (name) => on.close?.(name.replace(/^.*:/, "")),
    },
    { xmlMode: true, decodeEntities: true },
  );
  parser.write(xml);
  parser.end();
}

function readXlsx(content: Buffer): string[][] {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(new Uint8Array(content), { filter: (f) => f.name.startsWith("xl/") && f.name.endsWith(".xml") || f.name.endsWith(".rels") });
  } catch {
    return [];
  }
  const part = (path: string) => (files[path] ? strFromU8(files[path]!) : "");

  // The first sheet in the workbook's own order, through its relationship.
  let firstRel = "";
  walk(part("xl/workbook.xml"), { open: (n, a) => { if (n === "sheet" && !firstRel) firstRel = a["r:id"] ?? ""; } });
  let target = "";
  walk(part("xl/_rels/workbook.xml.rels"), { open: (n, a) => { if (n === "Relationship" && a.Id === firstRel) target = a.Target ?? ""; } });
  const sheetPath = target ? (target.startsWith("/") ? target.slice(1) : `xl/${target.replace(/^\.\//, "")}`) : "xl/worksheets/sheet1.xml";

  const shared: string[] = [];
  let current: string | null = null;
  let inPhonetic = false;
  walk(part("xl/sharedStrings.xml"), {
    open: (n) => { if (n === "si") current = ""; else if (n === "rPh") inPhonetic = true; },
    text: (t) => { if (current !== null && !inPhonetic) current += t; },
    close: (n) => { if (n === "si") { shared.push(current ?? ""); current = null; } else if (n === "rPh") inPhonetic = false; },
  });

  // A cell's link lives apart from its text: in the sheet's hyperlinks (through its relationships) or a HYPERLINK() formula.
  const sheetRels: Record<string, string> = {};
  const relsPath = sheetPath.replace(/([^/]+)$/, "_rels/$1.rels");
  walk(part(relsPath), { open: (n, a) => { if (n === "Relationship" && a.Id && a.Target && /hyperlink$/i.test(a.Type ?? "")) sheetRels[a.Id] = a.Target; } });
  const links = new Map<string, string>();
  const inRange = (r: number, c: number) => r >= 0 && r < MAX_TABLE_ROWS + 50 && c >= 0 && c < MAX_COLUMNS;

  const grid: string[][] = [];
  let rowIndex = -1;
  let col = 0;
  let type = "";
  let value: string | null = null;
  let formula: string | null = null;
  let collect = false;
  walk(part(sheetPath), {
    open: (n, a) => {
      if (n === "row") { rowIndex = a.r ? Number(a.r) - 1 : rowIndex + 1; col = 0; }
      else if (n === "c") { col = a.r ? columnIndex(a.r) : col; type = a.t ?? ""; value = ""; formula = null; }
      else if (n === "v" || (n === "t" && type === "inlineStr")) collect = true;
      else if (n === "f") formula = "";
      else if (n === "hyperlink" && a.ref) {
        const url = a["r:id"] ? sheetRels[a["r:id"]] : undefined;
        if (!url) return; // a link within the workbook (location only) isn't a web link
        const [from, to = from] = a.ref.split(":");
        const [r1, c1, r2, c2] = [rowOf(from!), columnIndex(from!), rowOf(to!), columnIndex(to!)];
        for (let r = r1; r <= Math.min(r2, r1 + MAX_TABLE_ROWS + 50); r++) for (let c = c1; c <= Math.min(c2, MAX_COLUMNS); c++) if (inRange(r, c)) links.set(`${r},${c}`, url);
      }
    },
    text: (t) => {
      if (collect && value !== null) value += t;
      else if (formula !== null) formula += t;
    },
    close: (n) => {
      if (n === "v" || n === "t") collect = false;
      else if (n === "c") {
        const v = value ?? "";
        const text = type === "s" ? shared[Number(v)] ?? "" : type === "b" ? (v === "1" ? "TRUE" : "FALSE") : v;
        if (inRange(rowIndex, col)) {
          if (text) (grid[rowIndex] ??= [])[col] = text;
          const url = formula?.match(/HYPERLINK\(\s*"((?:[^"]|"")+)"/i)?.[1]?.replace(/""/g, '"');
          if (url) links.set(`${rowIndex},${col}`, url);
        }
        value = null;
        formula = null;
        col++;
      }
    },
  });
  for (const [key, url] of links) {
    const [r, c] = key.split(",").map(Number) as [number, number];
    const row = (grid[r] ??= []);
    row[c] = withLink(row[c] ?? "", url);
  }
  return Array.from(grid, (row) => Array.from(row ?? [], (cell) => cell ?? ""));
}

/** A cell's text with its link kept: as a Markdown link for short text, or the address after it. */
function withLink(text: string, url: string): string {
  const t = text.trim();
  if (!/^(https?:|mailto:)/i.test(url) || t.includes(url)) return text || url;
  if (!t) return url;
  return t.includes("\n") || t.length > 200 ? `${text}\n${url}` : `[${t.replace(/[[\]]/g, "")}](${url})`;
}

/** "AB12" → 11 (0-based row). */
function rowOf(ref: string): number {
  return Number(ref.match(/\d+$/)?.[0] ?? 0) - 1;
}

/** "AB12" → 27 (0-based column). */
function columnIndex(ref: string): number {
  let n = 0;
  for (const ch of ref.replace(/\d+$/, "").toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** The tables of a question, checked: what the browser sends back. */
export function checkTable(value: unknown): ChatTable | undefined {
  if (value === undefined || value === null) return undefined;
  const t = value as { columns?: unknown; rows?: unknown };
  const isRow = (r: unknown): r is string[] => Array.isArray(r) && r.length <= MAX_COLUMNS && r.every((c) => typeof c === "string");
  if (!isRow(t.columns) || !Array.isArray(t.rows) || !t.rows.every(isRow)) return undefined;
  return {
    columns: t.columns.map((c) => c.slice(0, 200)),
    rows: t.rows.slice(0, MAX_TABLE_ROWS).map((r) => r.map((c) => c.slice(0, MAX_CELL_CHARS))),
  };
}

export interface DraftSpec {
  /** Column with the recipient's address. */
  to: string;
  /** Column with the subject; left out or the same as `body` when the body's first line is "Subject: …". */
  subject?: string;
  /** Column with the message. */
  body: string;
}

export interface TableDraft {
  to: string;
  subject: string;
  text: string;
}

const SUBJECT_LINE = /^\s*\**\s*(subject|tiêu đề|chủ đề)\s*\**\s*[:：]\s*\**\s*(.+?)\s*$/i;

/** "Subject: Hello\n\nHi Lan…" → subject and body. Text without a subject line stays whole. */
export function splitSubject(text: string): { subject: string; body: string } {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const first = lines.findIndex((l) => l.trim());
  const m = first >= 0 ? lines[first]!.match(SUBJECT_LINE) : null;
  if (!m) return { subject: "", body: text.trim() };
  return { subject: m[2]!.replace(/\*\*$/, "").trim(), body: lines.slice(first + 1).join("\n").trim() };
}

function column(table: ChatTable, name: string | undefined): number {
  if (!name) return -1;
  const want = name.trim().toLowerCase();
  return table.columns.findIndex((c) => c.trim().toLowerCase() === want);
}

const EMAIL = /[^\s<>,;"']+@[^\s<>,;"']+\.[^\s<>,;"']+/;

/** One draft per row that has an address; `skipped` counts rows left out. Throws when a column isn't in the table. */
export function draftsFromTable(table: ChatTable, spec: DraftSpec): { drafts: TableDraft[]; skipped: number } {
  const missing = [spec.to, spec.body, spec.subject].filter((n): n is string => !!n && column(table, n) < 0);
  if (missing.length) throw new Error(`The file has no column ${missing.map((n) => `"${n}"`).join(" or ")}. Its columns are: ${table.columns.join(", ")}.`);
  const to = column(table, spec.to);
  const body = column(table, spec.body);
  const subject = spec.subject && column(table, spec.subject) !== body ? column(table, spec.subject) : -1;
  const drafts: TableDraft[] = [];
  let skipped = 0;
  for (const row of table.rows) {
    const address = row[to]?.match(EMAIL)?.[0]?.toLowerCase();
    const raw = row[body] ?? "";
    const split = subject >= 0 ? { subject: row[subject]!.trim(), body: raw.trim() } : splitSubject(raw);
    if (!address || !(split.body || split.subject)) { skipped++; continue; }
    drafts.push({ to: address, subject: split.subject, text: split.body });
  }
  return { drafts, skipped };
}

/**
 * Links in a message as written in a spreadsheet: Markdown links, HTML links and bare web addresses. Only web
 * (http, https, www) and mailto addresses count; anything else stays text.
 */
const LINK = /\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)|<a\s[^>]*?href\s*=\s*["']((?:https?:\/\/|mailto:)[^"']+)["'][^>]*>([\s\S]*?)<\/a>|((?:https?:\/\/|www\.)[^\s<>"'\]]+)/gi;

type Piece = { text: string; href?: string };

function pieces(line: string): Piece[] {
  const out: Piece[] = [];
  let last = 0;
  for (const m of line.matchAll(LINK)) {
    let whole = m[0];
    let href = m[2] ?? m[3];
    let label = m[1] ?? (m[4] !== undefined ? m[4].replace(/<[^>]*>/g, "").trim() : undefined);
    if (m[5]) {
      // A bare address ends before trailing punctuation: "see https://x.com." links https://x.com.
      whole = m[5].replace(/[.,;:!?)]+$/, "");
      href = whole.startsWith("www.") ? `https://${whole}` : whole;
      label = whole;
    }
    if (m.index! > last) out.push({ text: line.slice(last, m.index) });
    out.push({ text: label || href!, href });
    last = m.index! + whole.length;
  }
  if (last < line.length) out.push({ text: line.slice(last) });
  return out;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Plain text as the compose editor's HTML: a paragraph per line, with its links clickable. */
export function textToHtml(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      if (!line.trim()) return "<p></p>";
      const html = pieces(line).map((p) => (p.href ? `<a href="${esc(p.href)}">${esc(p.text)}</a>` : esc(p.text))).join("");
      return `<p>${html}</p>`;
    })
    .join("");
}

/** The message as plain text: a link reads "label (address)". */
export function textWithLinks(text: string): string {
  return text
    .split("\n")
    .map((line) => pieces(line).map((p) => (p.href && p.text !== p.href && `https://${p.text}` !== p.href ? `${p.text} (${p.href})` : p.text)).join(""))
    .join("\n");
}
