import { SEARCH_OPERATORS, searchOperator } from "@theaiinc/missive-core";

/**
 * Suggestions under the search box, as it's typed. They understand what's
 * typed with or without operators: "dana@acme.com" offers from: and to:,
 * "invoice" offers category:invoice, "pdf" offers attachments named .pdf,
 * "from dana with attachments" offers from:dana has:attachment, and earlier
 * searches come back.
 */

export interface Suggestion {
  /** The whole search box after choosing it. */
  query: string;
  /** What the row says. */
  label: string;
  /** A short note beside it ("Sender", "Recent search"). */
  hint: string;
  kind: "recent" | "smart" | "operator" | "person" | "category" | "folder" | "file" | "date" | "text";
  /** Ends in an operator waiting for its value: keep typing rather than search. */
  partial?: boolean;
}

export interface SuggestContext {
  people: { name?: string; address: string }[];
  categories: string[];
  folders: { slug: string; name: string }[];
  recent: string[];
  /** Today, for date suggestions (tests pass one). */
  today?: Date;
}

const MAX = 8;
const FILE_TYPES = ["pdf", "doc", "docx", "xls", "xlsx", "csv", "ppt", "pptx", "zip", "png", "jpg", "jpeg", "gif", "txt", "ics", "eml", "heic", "mp4", "mov"];

const quote = (v: string) => (/\s/.test(v) ? `"${v}"` : v);

/** The text before the last term, and the last term (empty after a space). */
export function splitLast(input: string): { head: string; last: string } {
  // A key:"value being typed stays one term.
  const m = /(?:^|\s)((?:[\p{L}\p{N}_-]+:)?"[^"]*|\S+)$/u.exec(input);
  if (!m || /\s$/.test(input)) return { head: input, last: "" };
  const last = m[1] ?? "";
  return { head: input.slice(0, input.length - last.length), last };
}

function join(head: string, term: string): string {
  return `${head}${term}`.replace(/\s+/g, " ").trimStart();
}

const isoDay = (d: Date) => d.toISOString().slice(0, 10);
const daysAgo = (today: Date, n: number) => isoDay(new Date(today.getTime() - n * 86_400_000));

/**
 * Reads plain words as operators: "from dana", "to ann@x.com",
 * "about the budget", "with attachments", "unread", "pdfs", "invoices".
 * Gives the search in operators, or null when nothing was read.
 */
export function readNaturalSearch(input: string, ctx: Pick<SuggestContext, "categories" | "today">): string | null {
  const words = input.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  const out: string[] = [];
  let changed = false;
  const today = ctx.today ?? new Date();
  const cats = new Set(ctx.categories.map((c) => c.toLowerCase()));
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    const lw = w.toLowerCase();
    const next = words[i + 1];
    if (w.includes(":")) {
      out.push(w);
      continue;
    }
    if ((lw === "from" || lw === "by") && next && !next.includes(":")) {
      out.push(`from:${next}`);
      i++;
      changed = true;
    } else if ((lw === "to" || lw === "for") && next && /[@.]/.test(next)) {
      out.push(`to:${next}`);
      i++;
      changed = true;
    } else if ((lw === "about" || lw === "regarding" || lw === "re") && next && !next.includes(":")) {
      out.push(`subject:${next}`);
      i++;
      changed = true;
    } else if (/^(with|has|having)$/.test(lw) && next && /^(attachments?|files?|attached)$/i.test(next)) {
      out.push("has:attachment");
      i++;
      changed = true;
    } else if (/^(attachments?|attached)$/.test(lw)) {
      out.push("has:attachment");
      changed = true;
    } else if (lw === "unread") {
      out.push("is:unread");
      changed = true;
    } else if (FILE_TYPES.includes(lw.replace(/^\.|s$/g, ""))) {
      out.push(`filename:${lw.replace(/^\.|s$/g, "")}`);
      changed = true;
    } else if ([lw, lw.replace(/s$/, ""), lw.replace(/es$/, "")].some((v) => cats.has(v))) {
      out.push(`category:${[lw, lw.replace(/s$/, ""), lw.replace(/es$/, "")].find((v) => cats.has(v))}`);
      changed = true;
    } else if (lw === "today") {
      out.push(`after:${isoDay(today)}`);
      changed = true;
    } else if (lw === "yesterday") {
      out.push(`after:${daysAgo(today, 1)}`, `before:${isoDay(today)}`);
      changed = true;
    } else if ((lw === "this" || lw === "last" || lw === "past") && next && /^(week|month|year)$/i.test(next)) {
      const n = { week: 7, month: 30, year: 365 }[next.toLowerCase() as "week" | "month" | "year"];
      out.push(`after:${daysAgo(today, n)}`);
      i++;
      changed = true;
    } else {
      out.push(w);
    }
  }
  return changed ? out.join(" ") : null;
}

export function suggestSearches(input: string, ctx: SuggestContext): Suggestion[] {
  const out: Suggestion[] = [];
  const seen = new Set<string>();
  const add = (s: Suggestion) => {
    const key = s.query.trim().toLowerCase();
    if (!key || seen.has(key) || key === input.trim().toLowerCase()) return;
    seen.add(key);
    out.push(s);
  };
  const typed = input.trim().toLowerCase();
  const today = ctx.today ?? new Date();

  // Nothing typed: earlier searches, then what the box can do.
  if (!typed) {
    for (const r of ctx.recent.slice(0, 5)) add({ query: r, label: r, hint: "Recent search", kind: "recent" });
    for (const op of SEARCH_OPERATORS.slice(0, MAX - out.length)) {
      add({ query: `${op.key}:`, label: `${op.key}:${op.example}`, hint: op.hint, kind: "operator", partial: true });
    }
    return out.slice(0, MAX);
  }

  for (const r of ctx.recent) {
    if (out.length >= 3) break;
    if (r.toLowerCase().includes(typed)) add({ query: r, label: r, hint: "Recent search", kind: "recent" });
  }

  const smart = readNaturalSearch(input, ctx);
  if (smart) add({ query: smart, label: smart, hint: "Search for", kind: "smart" });

  const { head, last } = splitLast(input);
  const colon = last.indexOf(":");
  const people = (q: string) =>
    ctx.people
      .filter((p) => p.address.toLowerCase().includes(q) || (p.name ?? "").toLowerCase().includes(q))
      .slice(0, 3);

  if (colon > 0) {
    // key:value being typed: values for that key.
    const op = searchOperator(last.slice(0, colon));
    const value = last.slice(colon + 1).replace(/^"/, "").toLowerCase();
    if (op) {
      const put = (v: string, label: string, hint: string, kind: Suggestion["kind"]) =>
        add({ query: join(head, `${op.key}:${quote(v)} `), label, hint, kind });
      if (op.key === "from" || op.key === "to") {
        for (const p of people(value)) put(p.address, `${op.key}:${p.address}`, p.name ?? (op.key === "from" ? "Sender" : "Recipient"), "person");
      } else if (op.key === "category") {
        for (const c of ctx.categories.filter((c) => c.toLowerCase().startsWith(value))) put(c.toLowerCase(), `category:${c.toLowerCase()}`, "Category", "category");
      } else if (op.key === "in") {
        for (const f of ctx.folders.filter((f) => f.slug.startsWith(value) || f.name.toLowerCase().startsWith(value))) put(f.slug, `in:${f.slug}`, f.name, "folder");
      } else if (op.key === "filename") {
        for (const t of FILE_TYPES.filter((t) => t.startsWith(value)).slice(0, 5)) put(t, `filename:${t}`, `.${t} attachments`, "file");
      } else if (op.key === "after" || op.key === "before") {
        for (const [n, name] of [[0, "today"], [7, "a week ago"], [30, "a month ago"], [365, "a year ago"]] as const) {
          const d = daysAgo(today, n);
          if (d.startsWith(value)) put(d, `${op.key}:${d}`, name, "date");
        }
      } else if (op.values) {
        for (const v of op.values.filter((v) => v.startsWith(value))) put(v, `${op.key}:${v}`, op.hint, "operator");
      }
    }
    return out.slice(0, MAX);
  }

  if (last) {
    const lw = last.toLowerCase();
    // The start of an operator's name: "fr" → from:
    for (const op of SEARCH_OPERATORS) {
      const name = [op.key, ...op.aliases].find((n) => n.startsWith(lw) && n !== lw);
      if (name && lw.length >= 1) add({ query: join(head, `${op.key}:`), label: `${op.key}:`, hint: op.hint, kind: "operator", partial: true });
    }
    // An address or a domain: who sent it, or who it went to.
    if (/@|\.[a-z]{2,}$/i.test(lw) && !FILE_TYPES.includes(lw.split(".").pop() ?? "")) {
      add({ query: join(head, `from:${last} `), label: `from:${last}`, hint: "Sent by", kind: "person" });
      add({ query: join(head, `to:${last} `), label: `to:${last}`, hint: "Sent to", kind: "person" });
    }
    if (lw.length >= 2) {
      for (const p of people(lw)) {
        add({ query: join(head, `from:${p.address} `), label: `from:${p.address}`, hint: p.name ? `From ${p.name}` : "Sender", kind: "person" });
      }
      for (const c of ctx.categories.filter((c) => c.toLowerCase().startsWith(lw) || lw.startsWith(c.toLowerCase()))) {
        add({ query: join(head, `category:${c.toLowerCase()} `), label: `category:${c.toLowerCase()}`, hint: "Category", kind: "category" });
      }
      for (const f of ctx.folders.filter((f) => f.slug !== "inbox" && (f.slug.startsWith(lw) || f.name.toLowerCase().startsWith(lw)))) {
        add({ query: join(head, `in:${f.slug} `), label: `in:${f.slug}`, hint: `In ${f.name}`, kind: "folder" });
      }
      const ext = lw.replace(/^\*?\./, "").replace(/s$/, "");
      if (FILE_TYPES.some((t) => t.startsWith(ext)) || /\.[a-z0-9]{2,4}$/.test(lw)) {
        const name = FILE_TYPES.find((t) => t === ext) ?? (/\.[a-z0-9]{2,4}$/.test(lw) ? lw : FILE_TYPES.find((t) => t.startsWith(ext))!);
        add({ query: join(head, `filename:${name} `), label: `filename:${name}`, hint: "Attachment name", kind: "file" });
      }
      if (/^(att|file)/.test(lw)) add({ query: join(head, "has:attachment "), label: "has:attachment", hint: "Has attachments", kind: "file" });
      if ("unread".startsWith(lw)) add({ query: join(head, "is:unread "), label: "is:unread", hint: "Unread only", kind: "operator" });
      if (/^\d{4}(-\d{1,2}(-\d{1,2})?)?$/.test(lw)) {
        const d = lw.length === 4 ? `${lw}-01-01` : lw.length <= 7 ? `${lw}-01` : lw;
        add({ query: join(head, `after:${d} `), label: `after:${d}`, hint: "On or after", kind: "date" });
        add({ query: join(head, `before:${d} `), label: `before:${d}`, hint: "Before", kind: "date" });
      }
      add({ query: join(head, `subject:${quote(last)} `), label: `subject:${last}`, hint: "In the subject", kind: "text" });
      add({ query: join(head, `body:${quote(last)} `), label: `body:${last}`, hint: "In the message", kind: "text" });
    }
  }
  return out.slice(0, MAX);
}

// ── Recent searches, kept in this browser ──

const RECENT_KEY = "missive.recentSearches";
const RECENT_MAX = 10;

export function recentSearches(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function rememberSearch(query: string): string[] {
  const q = query.trim();
  if (!q) return recentSearches();
  const next = [q, ...recentSearches().filter((r) => r.toLowerCase() !== q.toLowerCase())].slice(0, RECENT_MAX);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {}
  return next;
}

export function forgetSearch(query: string): string[] {
  const next = recentSearches().filter((r) => r !== query);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {}
  return next;
}

// ── What the typed letters find in the mail (GET /api/v1/search/suggest) ──

export interface FoundSuggestions {
  people: { name?: string; address: string; from: number; to: number }[];
  subjects: { subject: string; count: number }[];
  files: { name: string; count: number }[];
  categories: { name: string; count: number }[];
}

/** The letters to ask the server about: the last word, or the value after from:/to:. */
export function lookupTerm(input: string): { key?: "from" | "to"; term: string } | null {
  const { last } = splitLast(input);
  const colon = last.indexOf(":");
  if (colon < 0) return last.length >= 2 ? { term: last } : null;
  const op = searchOperator(last.slice(0, colon));
  const value = last.slice(colon + 1).replace(/^"/, "");
  if ((op?.key === "from" || op?.key === "to") && value.length >= 2) return { key: op.key, term: value };
  return null;
}

const many = (n: number) => (n === 1 ? "1 message" : `${n} messages`);

/** Rows for what was found, replacing the word being typed. */
export function foundSuggestions(input: string, found: FoundSuggestions | undefined): Suggestion[] {
  const look = lookupTerm(input);
  if (!found || !look) return [];
  const { head } = splitLast(input);
  const out: Suggestion[] = [];
  for (const p of found.people) {
    // Typed after to:, or someone you mostly write to: to:; otherwise from:.
    const key = look.key ?? (p.to > p.from ? "to" : "from");
    const count = key === "to" ? p.to : p.from;
    out.push({
      query: join(head, `${key}:${p.address} `),
      label: p.name ? `${p.name} <${p.address}>` : p.address,
      hint: `${key === "to" ? "To" : "From"} · ${many(count || p.from + p.to)}`,
      kind: "person",
    });
  }
  if (look.key) return out;
  for (const s of found.subjects) {
    out.push({ query: join(head, `subject:${quote(s.subject.toLowerCase())} `), label: s.subject || "(no subject)", hint: `Subject · ${many(s.count)}`, kind: "text" });
  }
  for (const f of found.files) {
    out.push({ query: join(head, `filename:${quote(f.name.toLowerCase())} `), label: f.name, hint: `Attachment · ${many(f.count)}`, kind: "file" });
  }
  for (const c of found.categories) {
    out.push({ query: join(head, `category:${c.name} `), label: c.name, hint: `Category · ${many(c.count)}`, kind: "category" });
  }
  return out;
}

/**
 * The few rows to show: recent searches that match, then what the mail
 * has (most relevant first), then ways to read the words, then operators.
 */
export function mergeSuggestions(input: string, found: Suggestion[], local: Suggestion[], max = MAX): Suggestion[] {
  const seen = new Set<string>([input.trim().toLowerCase()]);
  const out: Suggestion[] = [];
  const recent = local.filter((s) => s.kind === "recent");
  const smart = local.filter((s) => s.kind === "smart");
  // With real matches found, the generic "subject:mai / body:mai" rows add nothing.
  const rest = local.filter((s) => s.kind !== "recent" && s.kind !== "smart" && !(found.length && s.kind === "text"));
  for (const s of [...recent.slice(0, 2), ...smart, ...found, ...rest]) {
    const key = s.query.trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= max) break;
  }
  return out;
}
