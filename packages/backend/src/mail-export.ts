import type { Missive, SearchQuery } from "@theaiinc/missive-core";

/** What an export may be narrowed by; the same filters as the message list. */
export type ExportFilter = Pick<SearchQuery, "folder" | "from" | "to" | "after" | "before" | "query">;

const FILTERS = ["folder", "from", "to", "after", "before", "query"] as const;
const PAGE = 200;
/** Excel holds 32,767 characters in a cell and spills the rest into other cells. */
const MAX_CELL = 32_000;
const HEADER = ["Date (UTC)", "Direction", "From name", "From address", "To name", "To address", "Cc", "Bcc", "Subject", "Message", "Attachments", "Folder", "Status", "Account", "Thread ID"];

/** Whether a question asks for mail as a file (English or Vietnamese): the chat exports it, never a rule. */
export function asksForExport(question: string): boolean {
  return /\bcsv\b|\bspreadsheet\b|\bexcel\b|\bexport(?:s|ed|ing)?\b|\bdownload\b|bảng tính|\bxuất\b|tải về/iu.test(question) && !/\brules?\b|quy tắc/iu.test(question);
}

/** The usable filters among what the model or a link gave. Throws, in words for the person, when a date isn't one. */
export function exportFilter(input: Record<string, unknown>): ExportFilter {
  const filter: ExportFilter = {};
  for (const key of FILTERS) {
    const value = input[key];
    if (typeof value !== "string" || !value.trim()) continue;
    const text = value.trim().slice(0, 300);
    if (key !== "after" && key !== "before") filter[key] = text;
    else {
      const date = new Date(text);
      if (Number.isNaN(date.getTime())) throw new Error(`"${text}" isn't a date.`);
      // A plain "before" day is meant to be included.
      filter[key] = key === "before" && /^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T23:59:59.999Z` : date.toISOString();
    }
  }
  return filter;
}

export const exportUrl = (filter: ExportFilter) => `/api/v1/export/mail.csv?${new URLSearchParams(filter as Record<string, string>)}`;
export const exportName = (filter: ExportFilter) => `missive-${(filter.folder ?? "mail").replace(/[^\p{L}\p{N}-]+/gu, "-")}-${new Date().toISOString().slice(0, 10)}.csv`;

function cell(value: string | undefined): string {
  let text = (value ?? "").replace(/\0/g, "");
  if (text.length > MAX_CELL) text = `${text.slice(0, MAX_CELL)} … (cut)`;
  // Mail is written by strangers: a leading =, +, - or @ would run as a formula in Excel or Sheets.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

type Person = { name?: string; address: string };
const people = (list: Person[] | undefined) => (list ?? []).map((p) => (p.name ? `${p.name} <${p.address}>` : p.address)).join("; ");
/** Names and addresses apart, so a list of contacts can be matched on the address. */
const recipients = (list: Person[] | undefined) => [(list ?? []).map((p) => p.name ?? "").filter(Boolean).join("; "), (list ?? []).map((p) => p.address.toLowerCase()).join("; ")];
const line = (cells: (string | undefined)[]) => `${cells.map(cell).join(",")}\r\n`;

export interface ExportStore {
  search(query: SearchQuery): Promise<{ missives: Missive[]; total: number }>;
  listAttachments(ids: string[]): Promise<{ missiveId: string; filename: string }[]>;
}

/** The matching mail as CSV, newest first, a page at a time. Opens in Excel with accents intact (UTF-8 mark). */
export async function* mailCsv(store: ExportStore, filter: ExportFilter): AsyncGenerator<string> {
  yield `\uFEFF${line(HEADER)}`;
  // Mail arriving meanwhile would shift the pages: stop at now, and never write a message twice.
  const query = { ...filter, before: filter.before ?? new Date().toISOString() };
  const seen = new Set<string>();
  for (let offset = 0; ; offset += PAGE) {
    const { missives } = await store.search({ ...query, query: query.query ?? "", limit: PAGE, offset } as SearchQuery);
    const fresh = missives.filter((m) => !seen.has(m.id) && seen.add(m.id));
    const files = new Map<string, string[]>();
    for (const f of await store.listAttachments(fresh.map((m) => m.id))) files.set(f.missiveId, [...(files.get(f.missiveId) ?? []), f.filename]);
    let out = "";
    for (const m of fresh) {
      out += line([
        m.receivedAt, m.direction === "outbound" ? "sent" : "received", m.from.name, m.from.address, ...recipients(m.to as Person[]), people(m.cc as Person[]), people(m.bcc as Person[]),
        m.subject, m.body, files.get(m.id)?.join("; "), m.folder, m.status, m.accountEmail, m.threadId,
      ]);
    }
    if (out) yield out;
    if (missives.length < PAGE) return;
  }
}
