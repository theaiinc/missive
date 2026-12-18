import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { strToU8, zipSync } from "fflate";
import { checkTable, draftsFromTable, parseDelimited, readTable, splitSubject, textToHtml, textWithLinks } from "../chat-table";
import { ChatService, asksForDrafts } from "../chat.service";
import { chatFiles, readChatFile, withFiles } from "../chat-files";
import { runAsUser } from "../request-context";

const fixture = readFileSync(join(__dirname, "fixtures/prospects.xlsx"));

describe("a spreadsheet attached in the chat", () => {
  it("reads the first sheet of an Excel file, line breaks and all", () => {
    const t = readTable("prospects.xlsx", fixture)!;
    expect(t.columns).toEqual(["company", "contact_name", "email", "email_draft"]);
    expect(t.rows).toHaveLength(3);
    expect(t.rows[0]).toEqual(["Phở Hòa", "Lan Nguyễn", "lan@phohoa.vn", "Subject: Bugmole cho Phở Hòa\n\nChào chị Lan,\nBugmole giúp quán…\n\nNhi Yen"]);
    expect(t.rows[1]![2]).toBe("");
  });

  it("reads inline strings, numbers and gaps between cells", () => {
    const xml = (s: string) => strToU8(s);
    const zip = zipSync({
      "xl/workbook.xml": xml('<workbook><sheets><sheet name="A" r:id="rId9"/></sheets></workbook>'),
      "xl/_rels/workbook.xml.rels": xml('<Relationships><Relationship Id="rId9" Target="worksheets/data.xml"/></Relationships>'),
      "xl/worksheets/data.xml": xml(
        '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>email</t></is></c><c r="C1" t="inlineStr"><is><t>n</t></is></c></row>' +
          '<row r="3"><c r="A3" t="inlineStr"><is><t>a@b.co</t></is></c><c r="C3"><v>42</v></c></row></sheetData></worksheet>',
      ),
    });
    expect(readTable("x.xlsx", Buffer.from(zip))).toEqual({ columns: ["email", "Column 2", "n"], rows: [["a@b.co", "", "42"]] });
  });

  it("reads CSV with quoted line breaks, and leaves other files alone", () => {
    expect(parseDelimited('a,b\r\n"x, y","line 1\nline ""2"""\n', ",")).toEqual([["a", "b"], ["x, y", 'line 1\nline "2"']]);
    expect(readTable("a.csv", Buffer.from("email\n"))).toBeNull();
    expect(readTable("a.pdf", fixture)).toBeNull();
    expect(readTable("broken.xlsx", Buffer.from("not a zip"))).toBeNull();
  });

  it("tells the AI the sheet's real size, since the text it reads may be cut", () => {
    const q = withFiles("How many?", [{ name: "p.xlsx", text: "| company |", table: readTable("p.xlsx", fixture)! }]);
    expect(q).toContain("=== FILE 1: p.xlsx (spreadsheet: 3 rows below the header; columns: company, contact_name, email, email_draft) ===");
  });

  it("goes back to the browser with the file's text, and comes back checked", async () => {
    const read = await readChatFile("list.csv", Buffer.from("email,draft\na@b.co,Hi\n"));
    expect(read.table).toEqual({ columns: ["email", "draft"], rows: [["a@b.co", "Hi"]] });
    const [file] = chatFiles([{ name: "list.csv", text: "x", table: { columns: ["email"], rows: [["a@b.co"], [1]] } }]);
    expect(file!.table).toBeUndefined();
    expect(checkTable({ columns: ["e"], rows: [["a"]] })).toEqual({ columns: ["e"], rows: [["a"]] });
  });
});

describe("drafts from a spreadsheet", () => {
  const table = readTable("prospects.xlsx", fixture)!;

  it("splits a subject line off the message", () => {
    expect(splitSubject("Subject: Hello\n\nHi Lan")).toEqual({ subject: "Hello", body: "Hi Lan" });
    expect(splitSubject("**Subject:** Quick idea\n\nHi")).toEqual({ subject: "Quick idea", body: "Hi" });
    expect(splitSubject("Tiêu đề: Chào\nNội dung")).toEqual({ subject: "Chào", body: "Nội dung" });
    expect(splitSubject("Hi Lan,\nthanks")).toEqual({ subject: "", body: "Hi Lan,\nthanks" });
  });

  it("makes one per row with an address, from one column holding subject and message", () => {
    const { drafts, skipped } = draftsFromTable(table, { to: "Email", subject: "email_draft", body: "email_draft" });
    expect(skipped).toBe(1);
    expect(drafts).toEqual([
      { to: "lan@phohoa.vn", subject: "Bugmole cho Phở Hòa", text: "Chào chị Lan,\nBugmole giúp quán…\n\nNhi Yen" },
      { to: "ann@acme.com", subject: "Quick idea for Acme", text: "Hi Ann,\n<b>not html</b> & more" },
    ]);
    expect(() => draftsFromTable(table, { to: "mail", body: "email_draft" })).toThrow('no column "mail"');
  });

  it("writes the message as the editor's paragraphs, escaped", () => {
    expect(textToHtml("Hi <Ann>\n\n& bye")).toBe("<p>Hi &lt;Ann&gt;</p><p></p><p>&amp; bye</p>");
  });

  it("is offered only when the question asks for drafts", () => {
    expect(asksForDrafts("Create email drafts using the attached file.")).toBe(true);
    expect(asksForDrafts("tạo thư nháp cho từng dòng")).toBe(true);
    expect(asksForDrafts("summarize this file")).toBe(false);
  });
});

describe("links in a spreadsheet's drafts", () => {
  const links = readTable("links.xlsx", readFileSync(join(__dirname, "fixtures/links.xlsx")))!;

  it("keeps a cell's Excel hyperlink, which lives apart from its text", () => {
    expect(links.rows[2]![2]).toBe("[Visit site](https://celllink.example/page)");
    expect(links.rows[2]![3]).toBe("Subject: Cell link\n\nHi,\nWhole cell is a link.\nhttps://bodylink.example/");
  });

  it("keeps a HYPERLINK() formula's address with the text Excel shows", () => {
    const zip = zipSync({
      "xl/workbook.xml": strToU8('<workbook><sheets><sheet name="A" r:id="r1"/></sheets></workbook>'),
      "xl/_rels/workbook.xml.rels": strToU8('<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/></Relationships>'),
      "xl/worksheets/sheet1.xml": strToU8(
        '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>site</t></is></c></row>' +
          '<row r="2"><c r="A2" t="str"><f>HYPERLINK("https://bugmole.com/?a=""1""","Bugmole")</f><v>Bugmole</v></c></row></sheetData></worksheet>',
      ),
    });
    expect(readTable("f.xlsx", Buffer.from(zip))!.rows[0]).toEqual(['[Bugmole](https://bugmole.com/?a="1")']);
  });

  it("makes web addresses, Markdown links and HTML links clickable, and leaves the rest as text", () => {
    const html = textToHtml("See https://bugmole.com/demo?a=1&b=2. Or www.bugmole.com\nBook a [call](https://cal.com/nhi) or <a href=\"https://bugmole.com/case\">our case</a>.\n<b>x</b> [bad](javascript:alert(1))");
    expect(html).toBe(
      '<p>See <a href="https://bugmole.com/demo?a=1&amp;b=2">https://bugmole.com/demo?a=1&amp;b=2</a>. Or <a href="https://www.bugmole.com">www.bugmole.com</a></p>' +
        '<p>Book a <a href="https://cal.com/nhi">call</a> or <a href="https://bugmole.com/case">our case</a>.</p>' +
        "<p>&lt;b&gt;x&lt;/b&gt; [bad](javascript:alert(1))</p>",
    );
    expect(textWithLinks("Book a [call](https://cal.com/nhi), see www.x.com")).toBe("Book a call (https://cal.com/nhi), see www.x.com");
  });
});

describe("the chat saving drafts", () => {
  const user = { id: "u1", email: "nhi.yen@bugmole.com" } as any;
  function service() {
    const saved: any[] = [];
    const drafts = { upsert: vi.fn(async (d: any) => { saved.push(d); return d; }) };
    const groups = { addressesOf: vi.fn(async () => [{ address: "nhi.yen@mail.bugmole.com", displayName: "Nhi Yen", kind: "group" }]) };
    const connectors = { listAll: vi.fn(async () => []) };
    const chat = new ChatService({} as any, {} as any, connectors as any, drafts as any, groups as any, {} as any);
    return { chat, saved };
  }
  const sources = [{ file: 1, name: "prospects.xlsx", table: readTable("prospects.xlsx", fixture)! }];
  const question = "Create drafts. Sender: nhi.yen@mail.bugmole.com";
  const call = (chat: ChatService, text: string, q = question) => runAsUser(user, () => (chat as any).processToolCalls(text, { question: q, sources }));

  it("saves every row as a draft from the address asked for, and sends nothing", async () => {
    const { chat, saved } = service();
    const out = await call(chat, 'Saving them now.\nTOOL_CALL:createDrafts({"file": 1, "from": "Nhi.Yen@mail.bugmole.com", "to": "email", "subject": "email_draft", "body": "email_draft"})');
    expect(out.cleanedContent).toBe(""); // only what the tool did is shown, not the model's announcement
    expect(out.results[0]).toMatchObject({ success: true, message: expect.stringContaining("Saved 2 drafts from nhi.yen@mail.bugmole.com") });
    expect(out.results[0].message).toContain("1 row without an address or message was left out");
    expect(saved[0]).toEqual({
      mailbox: "nhi.yen@mail.bugmole.com",
      payload: { from: "nhi.yen@mail.bugmole.com", fromName: "Nhi Yen", to: "lan@phohoa.vn", subject: "Bugmole cho Phở Hòa", html: expect.stringContaining("<p>Chào chị Lan,</p>"), text: expect.any(String) },
    });
  });

  it("refuses an address that isn't yours, and anything else while files are attached", async () => {
    const { chat, saved } = service();
    const out = await call(chat, 'TOOL_CALL:createDrafts({"file": 1, "from": "ceo@other.com", "to": "email", "body": "email_draft"})\nTOOL_CALL:moveThread({"threadId": "t", "folder": "trash"})');
    expect(out.results.map((r: any) => [r.success, r.message])).toEqual([
      [false, "You can't send from ceo@other.com, so no drafts were saved."],
      [false, "That can't be done while files are attached."],
    ]);
    expect(saved).toHaveLength(0);
  });

  it("saves nothing when the question didn't say which of several addresses to send from", async () => {
    const { chat, saved } = service();
    const groups = (chat as any).groups;
    groups.addressesOf.mockResolvedValue([{ address: "nhi.yen@bugmole.com", kind: "mailbox" }, { address: "nhi.yen@mail.bugmole.com", kind: "group" }]);
    const out = await call(chat, 'TOOL_CALL:createDrafts({"file": 1, "from": "nhi.yen@bugmole.com", "to": "email", "body": "email_draft"})', "make drafts from this");
    expect(out.results[0]).toEqual({ name: "createDrafts", success: false, message: "No drafts were saved yet: say which address they're from (nhi.yen@bugmole.com, nhi.yen@mail.bugmole.com)." });
    expect(saved).toHaveLength(0);
  });

  it("offers only the addresses Compose can send from", async () => {
    const { chat } = service();
    (chat as any).groups.addressesOf.mockResolvedValue([
      { address: "nhi.yen@mail.bugmole.com", kind: "group", role: "owner" },
      { address: "hello@bugmole.com", kind: "group", role: "member" },
    ]);
    const text = await runAsUser(user, () => (chat as any).draftToolDefinition(sources));
    expect(text).toContain("It must be one of theirs: nhi.yen@mail.bugmole.com.");
  });

  it("tells the model the columns and the addresses it may use", async () => {
    const { chat } = service();
    const text = await runAsUser(user, () => (chat as any).draftToolDefinition(sources));
    expect(text).toContain("File 1 (prospects.xlsx): 3 rows; columns: company, contact_name, email, email_draft");
    expect(text).toContain("It must be one of theirs: nhi.yen@mail.bugmole.com.");
  });
});
