import { describe, expect, it } from "vitest";
import { foundSuggestions, lookupTerm, mergeSuggestions, readNaturalSearch, splitLast, suggestSearches, type SuggestContext } from "../searchSuggest";

const ctx: SuggestContext = {
  people: [{ name: "Mai Tran", address: "mai@acme.com" }, { name: "Dana Lee", address: "dana@example.com" }],
  categories: ["invoice", "lead", "newsletter"],
  folders: [{ slug: "inbox", name: "Inbox" }, { slug: "archive", name: "Archive" }],
  recent: ["from:dana budget", "invoice march"],
  today: new Date("2026-12-29T12:00:00Z"),
};
const queries = (input: string) => suggestSearches(input, ctx).map((s) => s.query.trim());

describe("search suggestions", () => {
  it("shows recent searches and operators in an empty box", () => {
    const s = suggestSearches("", ctx);
    expect(s[0]).toMatchObject({ query: "from:dana budget", kind: "recent" });
    expect(s.some((x) => x.query === "from:" && x.partial)).toBe(true);
  });

  it("reads an address without from:", () => {
    expect(queries("dana@example.com")).toEqual(expect.arrayContaining(["from:dana@example.com", "to:dana@example.com"]));
  });

  it("reads a name, a category, a file type and attachments without operators", () => {
    expect(queries("mai")).toContain("from:mai@acme.com");
    expect(queries("invo")).toContain("category:invoice");
    expect(queries("pdf")).toContain("filename:pdf");
    expect(queries("attach")).toContain("has:attachment");
    expect(queries("unr")).toContain("is:unread");
    expect(queries("arch")).toContain("in:archive");
  });

  it("completes an operator's name and its values", () => {
    expect(queries("budget fr")).toContain("budget from:");
    expect(queries("from:ma")).toContain("from:mai@acme.com");
    expect(queries("category:l")).toContain("category:lead");
    expect(queries("after:2026-12")).toContain("after:2026-12-22");
  });

  it("reads plain phrases as operators", () => {
    expect(readNaturalSearch("from dana with attachments", ctx)).toBe("from:dana has:attachment");
    expect(readNaturalSearch("invoices last week", ctx)).toBe("category:invoice after:2026-12-22");
    expect(readNaturalSearch("pdfs about budget", ctx)).toBe("filename:pdf subject:budget");
    expect(readNaturalSearch("lunch plans", ctx)).toBeNull();
  });

  it("keeps a quoted value being typed as one term", () => {
    expect(splitLast('from:dana subject:"weekly re')).toEqual({ head: "from:dana ", last: 'subject:"weekly re' });
    expect(splitLast("from:dana ")).toEqual({ head: "from:dana ", last: "" });
  });
});

describe("what the mail has for the typed letters", () => {
  const found = {
    people: [{ name: "Mai Tran", address: "mai@acme.com", from: 12, to: 1 }, { address: "maintenance@b.com", from: 0, to: 3 }],
    subjects: [{ subject: "Mail delivery report", count: 2 }],
    files: [{ name: "Maintenance plan.pdf", count: 1 }],
    categories: [],
  };

  it("asks about the last word, or a from:/to: value", () => {
    expect(lookupTerm("budget mai")).toEqual({ term: "mai" });
    expect(lookupTerm("to:ma")).toEqual({ key: "to", term: "ma" });
    expect(lookupTerm("m")).toBeNull();
    expect(lookupTerm("has:att")).toBeNull();
  });

  it("turns what it found into searches, replacing the word", () => {
    const rows = foundSuggestions("budget mai", found);
    expect(rows.map((r) => r.query.trim())).toEqual([
      "budget from:mai@acme.com",
      "budget to:maintenance@b.com",
      'budget subject:"mail delivery report"',
      'budget filename:"maintenance plan.pdf"',
    ]);
    expect(rows[0]).toMatchObject({ label: "Mai Tran <mai@acme.com>", hint: "From · 12 messages" });
  });

  it("shows a few: what was found first, without the generic rows", () => {
    const merged = mergeSuggestions("mai", foundSuggestions("mai", found), suggestSearches("mai", ctx), 5);
    expect(merged.length).toBeLessThanOrEqual(5);
    expect(merged.filter((s) => s.kind === "person").length).toBe(2);
    expect(merged[0]!.query.trim()).toBe("from:mai@acme.com");
    expect(merged.some((s) => s.query.startsWith("body:"))).toBe(false);
  });
});
