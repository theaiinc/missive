import { describe, expect, it } from "vitest";
import { gmailSearch, hasSearchOperators, parseSearch } from "../search-syntax";

describe("search operators", () => {
  it("splits operators from free words", () => {
    const p = parseSearch('budget from:Dana subject:"Weekly Report" has:attachment filename:pdf category:Invoice is:unread');
    expect(p.text).toBe("budget");
    expect(p.from).toEqual(["dana"]);
    expect(p.subject).toEqual(["weekly report"]);
    expect(p.hasAttachment).toBe(true);
    expect(p.filename).toEqual(["pdf"]);
    expect(p.category).toEqual(["invoice"]);
    expect(p.status).toBe("unread");
    expect(hasSearchOperators(p)).toBe(true);
  });

  it("takes other names for them", () => {
    const p = parseSearch("desc:refund attachment:contract label:lead since:2026/1/5 folder:archive");
    expect(p.body).toEqual(["refund"]);
    expect(p.filename).toEqual(["contract"]);
    expect(p.category).toEqual(["lead"]);
    expect(p.after).toBe("2026-01-05");
    expect(p.folder).toBe("archive");
  });

  it("leaves words with a colon that aren't operators", () => {
    const p = parseSearch("re: meeting at 10:30 https://acme.com/x");
    expect(p.text).toBe("re: meeting at 10:30 https://acme.com/x");
    expect(hasSearchOperators(p)).toBe(false);
  });

  it("keeps a bad date or value as words", () => {
    expect(parseSearch("after:tomorrow").text).toBe("after:tomorrow");
    expect(parseSearch("is:starred").text).toBe("is:starred");
    expect(parseSearch("from:").from).toEqual([]);
  });

  it("writes Gmail's search without Missive's own operators", () => {
    expect(gmailSearch(parseSearch('from:dana body:refund category:lead subject:"q3 plan" after:2026-01-05'))).toBe(
      'from:dana subject:"q3 plan" refund after:2026/01/05',
    );
  });
});
