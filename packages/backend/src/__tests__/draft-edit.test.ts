import { describe, expect, it, vi } from "vitest";
import { editHtml, editText, safeLink } from "../draft-edit";
import { ChatService } from "../chat.service";
import { runAsUser } from "../request-context";

const CAL = "https://calendly.com/nhi-yen-bugmole/30min";

describe("editing drafts' text", () => {
  it("links the words wherever they are, keeping their wording, but not inside tags or other links", () => {
    const html = '<p>Hi,</p><p>Book a call HERE or <strong>book a call here</strong>.</p><p><a href="https://x.com">Book a call HERE</a></p><p><img alt="Book a call HERE"></p>';
    const out = editHtml(html, { find: "Book a call HERE", link: CAL });
    expect(out.count).toBe(2);
    expect(out.html).toBe(
      `<p>Hi,</p><p><a href="${CAL}">Book a call HERE</a> or <strong><a href="${CAL}">book a call here</a></strong>.</p><p><a href="https://x.com">Book a call HERE</a></p><p><img alt="Book a call HERE"></p>`,
    );
  });

  it("replaces words, inside links too, escaping what it writes", () => {
    const out = editHtml('<p>Q3 &amp; Q4 <a href="https://x.com">Q3 &amp; Q4</a></p>', { find: "Q3 & Q4", replace: "<2027>" });
    expect(out).toEqual({ html: '<p>&lt;2027&gt; <a href="https://x.com">&lt;2027&gt;</a></p>', count: 2 });
    expect(editText("Book a call HERE.", { find: "book a call here", link: CAL })).toBe(`Book a call HERE (${CAL}).`);
  });

  it("accepts only web and mailto links", () => {
    expect(safeLink(CAL)).toBe(CAL);
    expect(safeLink("calendly.com/nhi")).toBe("https://calendly.com/nhi");
    expect(safeLink("mailto:a@b.co")).toBe("mailto:a@b.co");
    expect(safeLink("javascript:alert(1)")).toBeNull();
    expect(safeLink("not a link")).toBeNull();
  });
});

describe("the chat editing drafts", () => {
  const user = { id: "u1", email: "nhi.yen@bugmole.com" } as any;
  function service(list: any[]) {
    const saved: any[] = [];
    const drafts = { list: vi.fn(async () => list), upsert: vi.fn(async (d: any) => { saved.push(d); return d; }) };
    const chat = new ChatService({} as any, {} as any, { listAll: async () => [] } as any, drafts as any, {} as any, {} as any);
    return { chat, saved };
  }
  const draft = (id: string, subject: string, html: string) => ({ id, mailbox: "nhi.yen@mail.bugmole.com", payload: { subject, html, text: html.replace(/<[^>]*>/g, ""), to: "a@x.com" } });

  it("links the words in each of your drafts that has them, and says which", async () => {
    const { chat, saved } = service([draft("1", "Hello Lan", "<p>Book a call HERE</p>"), draft("2", "Hi Ann", "<p>No link words</p>")]);
    const out = await runAsUser(user, () => (chat as any).processToolCalls(`Done.\nTOOL_CALL:editDrafts({"find": "Book a call HERE", "link": "${CAL}"})`));
    expect(out.results[0]).toEqual({
      name: "editDrafts",
      success: true,
      message: `Linked "Book a call HERE" to ${CAL} in 1 draft (1 place): "Hello Lan". 1 draft doesn't have those words and wasn't changed. Nothing was sent.`,
    });
    expect(saved).toEqual([{ id: "1", mailbox: "nhi.yen@mail.bugmole.com", payload: { subject: "Hello Lan", to: "a@x.com", html: `<p><a href="${CAL}">Book a call HERE</a></p>`, text: `Book a call HERE (${CAL})` } }]);
  });

  it("changes nothing when no draft has the words, or the link isn't a web address", async () => {
    const { chat, saved } = service([draft("1", "Hello", "<p>Hi</p>")]);
    const out = await runAsUser(user, () => (chat as any).processToolCalls('TOOL_CALL:editDrafts({"find": "Book a call HERE", "link": "https://cal.com/x"})\nTOOL_CALL:editDrafts({"find": "Hi", "link": "javascript:alert(1)"})'));
    expect(out.results.map((r: any) => r.success)).toEqual([false, false]);
    expect(out.results[0].message).toBe('None of your 1 draft has the words "Book a call HERE", so nothing was changed.');
    expect(saved).toHaveLength(0);
  });

  it("never turns a request about drafts into a rule", async () => {
    const { chat } = service([]);
    const ask = vi.spyOn(chat, "chat");
    const out = await chat.proposeRule('for all emails in the "Drafts", attach this link into "Book a call HERE" https://calendly.com/x');
    expect(out).toEqual({ proposal: null, message: "" });
    expect(ask).not.toHaveBeenCalled();
  });
});
