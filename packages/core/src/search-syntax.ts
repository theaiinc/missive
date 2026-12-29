// ──────────────────────────────────────────────
// Search operators, as in Gmail: from:ann subject:"weekly report"
// has:attachment filename:pdf category:invoice is:unread after:2026-01-01
// One parser for the server (what to match) and the page (what to suggest).
// ──────────────────────────────────────────────

/** One operator a search box understands, for the page's suggestions too. */
export interface SearchOperator {
  /** What is typed before the colon. */
  key: string;
  /** Other names for it ("desc" for body). */
  aliases: string[];
  /** One line on what it finds. */
  hint: string;
  /** An example value. */
  example: string;
  /** The values it takes, when there are few (has:, is:). */
  values?: string[];
}

export const SEARCH_OPERATORS: SearchOperator[] = [
  { key: "from", aliases: ["sender"], hint: "Sent by a person or address", example: "ann@example.com" },
  { key: "to", aliases: ["recipient"], hint: "Sent to a person or address", example: "me@example.com" },
  { key: "subject", aliases: ["title"], hint: "Words in the subject", example: "\"weekly report\"" },
  { key: "body", aliases: ["desc", "description", "text"], hint: "Words in the message itself", example: "invoice" },
  { key: "has", aliases: [], hint: "Has attachments", example: "attachment", values: ["attachment"] },
  { key: "filename", aliases: ["attachment", "file"], hint: "An attachment's name or type", example: "pdf" },
  { key: "category", aliases: ["label", "classification"], hint: "Missive's category for it", example: "invoice" },
  { key: "is", aliases: [], hint: "Read or unread", example: "unread", values: ["unread", "read"] },
  { key: "after", aliases: ["since", "newer"], hint: "On or after a date", example: "2026-01-31" },
  { key: "before", aliases: ["until", "older"], hint: "Before a date", example: "2026-12-31" },
  { key: "in", aliases: ["folder"], hint: "In a folder", example: "archive" },
];

const BY_NAME = new Map<string, SearchOperator>();
for (const op of SEARCH_OPERATORS) for (const name of [op.key, ...op.aliases]) BY_NAME.set(name, op);

/** The operator a name stands for ("desc" → body), or undefined. */
export function searchOperator(name: string): SearchOperator | undefined {
  return BY_NAME.get(name.toLowerCase());
}

/** A search, split into its operators and its free words. All lowercase. */
export interface ParsedSearch {
  /** Words not given to an operator, as one string. */
  text: string;
  from: string[];
  to: string[];
  subject: string[];
  body: string[];
  filename: string[];
  category: string[];
  hasAttachment: boolean;
  status?: "read" | "unread";
  after?: string;
  before?: string;
  folder?: string;
}

/** A term of the search: `key:value`, `key:"two words"`, a "quoted phrase" or a word. */
const TERM = /([\p{L}\p{N}_-]+):(?:"([^"]*)"?|(\S*))|"([^"]*)"?|(\S+)/gu;

/**
 * Splits a search into operators and free words. A word with a colon that
 * isn't an operator ("re:", "10:30", a link) stays a free word.
 */
export function parseSearch(input: string): ParsedSearch {
  const out: ParsedSearch = { text: "", from: [], to: [], subject: [], body: [], filename: [], category: [], hasAttachment: false };
  const words: string[] = [];
  for (const m of (input ?? "").matchAll(TERM)) {
    const op = m[1] !== undefined ? searchOperator(m[1]) : undefined;
    if (!op) {
      const word = m[1] !== undefined ? m[0] : (m[4] ?? m[5] ?? "");
      if (word.trim()) words.push(word.trim().toLowerCase());
      continue;
    }
    const value = (m[2] ?? m[3] ?? "").trim().toLowerCase();
    if (!value) continue;
    switch (op.key) {
      case "from":
      case "to":
      case "subject":
      case "body":
      case "filename":
      case "category":
        out[op.key].push(value);
        break;
      case "has":
        if (/^(attachments?|files?)$/.test(value)) out.hasAttachment = true;
        else words.push(m[0].toLowerCase());
        break;
      case "is":
        if (value === "read" || value === "unread") out.status = value;
        else words.push(m[0].toLowerCase());
        break;
      case "after":
      case "before": {
        const day = searchDate(value);
        if (day) out[op.key] = day;
        else words.push(m[0].toLowerCase());
        break;
      }
      case "in":
        out.folder = value;
        break;
    }
  }
  out.text = words.join(" ");
  return out;
}

/** True when the search uses an operator (not only free words). */
export function hasSearchOperators(p: ParsedSearch): boolean {
  return !!(
    p.from.length || p.to.length || p.subject.length || p.body.length || p.filename.length || p.category.length ||
    p.hasAttachment || p.status || p.after || p.before || p.folder
  );
}

/** "2026-01-31", "2026/1/31" → "2026-01-31"; anything else → undefined. */
function searchDate(value: string): string | undefined {
  const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(value);
  if (!m) return undefined;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return undefined;
  return date.toISOString().slice(0, 10);
}

/**
 * The search for Gmail's own search box, which knows the same operators
 * but not Missive's categories or folders. Body words become plain words.
 */
export function gmailSearch(p: ParsedSearch): string {
  const q = (v: string) => (/\s/.test(v) ? `"${v}"` : v);
  const parts: string[] = [];
  if (p.text) parts.push(p.text);
  for (const v of p.from) parts.push(`from:${q(v)}`);
  for (const v of p.to) parts.push(`to:${q(v)}`);
  for (const v of p.subject) parts.push(`subject:${q(v)}`);
  for (const v of p.body) parts.push(q(v));
  for (const v of p.filename) parts.push(`filename:${q(v)}`);
  if (p.hasAttachment) parts.push("has:attachment");
  if (p.status) parts.push(`is:${p.status}`);
  if (p.after) parts.push(`after:${p.after.replace(/-/g, "/")}`);
  if (p.before) parts.push(`before:${p.before.replace(/-/g, "/")}`);
  return parts.join(" ");
}
