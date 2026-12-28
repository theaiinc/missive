import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import { describe, expect, it, vi } from "vitest";
import { asksForExport, exportFilter, mailCsv } from "../mail-export";
import { parseDelimited } from "../chat-table";
import { ChatService } from "../chat.service";
import { MissiveController } from "../missive.controller";
import { validateRuleActions } from "../rule-webhook";

const mail = (n: number, over: Record<string, unknown> = {}) => ({
  id: `m${n}`, threadId: `t${n}`, direction: "outbound", from: { name: "Nhi Yen", address: "nhi@bugmole.com" }, to: [{ name: "Lan", address: "lan@phohoa.vn" }, { address: "b@x.com" }],
  subject: `Hello ${n}`, body: "Chào chị,\n\"Bugmole\", nhé", folder: "sent", status: "read", receivedAt: "2026-12-20T01:02:03.000Z", ...over,
});
const store = (all: any[]) => ({
  search: vi.fn(async (q: any) => ({ missives: all.slice(q.offset, q.offset + q.limit), total: all.length })),
  listAttachments: vi.fn(async (ids: string[]) => (ids.includes("m0") ? [{ missiveId: "m0", filename: "a.pdf" }, { missiveId: "m0", filename: "b.png" }] : [])),
  listFolders: vi.fn(async () => [{ name: "Inbox", slug: "inbox" }, { name: "Sent", slug: "sent" }]),
});
const read = async (s: any, filter = {}) => {
  let out = "";
  for await (const page of mailCsv(s, filter)) out += page;
  return out;
};

describe("mail as CSV", () => {
  it("has a row per message with every detail, readable back", async () => {
    const text = await read(store([mail(0)]), { folder: "sent" });
    expect(text.startsWith("\uFEFFDate (UTC),Direction,")).toBe(true);
    const [header, row] = parseDelimited(text, ",");
    expect(row).toHaveLength(header!.length);
    expect(row!.slice(0, 11)).toEqual(["2026-12-20T01:02:03.000Z", "sent", "Nhi Yen", "nhi@bugmole.com", "Lan", "lan@phohoa.vn; b@x.com", "", "", "Hello 0", 'Chào chị,\n"Bugmole", nhé', "a.pdf; b.png"]);
  });

  it("goes through every page, once each, as of the start", async () => {
    const all = Array.from({ length: 450 }, (_, i) => mail(i));
    const s = store(all);
    // Mail that moved down a page since the last one was read.
    s.search.mockImplementation(async (q: any) => ({ missives: q.offset ? all.slice(q.offset - 1, q.offset - 1 + q.limit) : all.slice(0, q.limit), total: 450 }));
    const rows = parseDelimited(await read(s), ",").slice(1);
    expect(new Set(rows.map((r) => r[8])).size).toBe(450);
    expect(rows).toHaveLength(450);
    expect(new Set(s.search.mock.calls.map(([q]) => q.before)).size).toBe(1);
  });

  it("never lets a message run as a formula, and fits Excel's cells", async () => {
    const rows = parseDelimited(await read(store([mail(1, { subject: '=HYPERLINK("http://x")', body: "a".repeat(40_000) })])), ",");
    expect(rows[1]![8]).toBe('\'=HYPERLINK("http://x")');
    expect(rows[1]![9]!.length).toBeLessThan(32_767);
  });

  it("takes only its own filters, and whole days", () => {
    expect(exportFilter({ folder: "sent", before: "2026-12-20", after: "2026-12-01", limit: "1", x: 1 })).toEqual({ folder: "sent", after: "2026-12-01T00:00:00.000Z", before: "2026-12-20T23:59:59.999Z" });
    expect(() => exportFilter({ after: "soon" })).toThrow('"soon" isn\'t a date.');
  });
});

describe("the download", () => {
  const get = async (s: any, query: string) => {
    const controller = new MissiveController({} as any, {} as any, {} as any, s, {} as any, {} as any);
    const app = express();
    app.get("/mail.csv", (req, res) => void controller.exportMail(req.query as any, res).catch((e) => res.status(e.getStatus?.() ?? 500).end()));
    const server = app.listen(0);
    await once(server, "listening");
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mail.csv?${query}`);
      return { status: res.status, headers: res.headers, text: await res.text() };
    } finally {
      server.close();
    }
  };

  it("sends a big folder whole, as a file", async () => {
    const res = await get(store(Array.from({ length: 1_000 }, (_, i) => mail(i, { body: "x".repeat(2_000) }))), "folder=sent");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("content-disposition")).toContain("attachment; filename=");
    expect(parseDelimited(res.text, ",")).toHaveLength(1_001);
  });

  it("fails plainly, never as a file that looks complete", async () => {
    expect((await get(store([]), "after=soon")).status).toBe(400);
    const down = store([]);
    down.search.mockRejectedValue(new Error("database down"));
    expect((await get(down, "")).status).toBe(500);
    const midway = store([]);
    midway.search.mockResolvedValueOnce({ missives: Array.from({ length: 200 }, (_, i) => mail(i)), total: 400 }).mockRejectedValue(new Error("gone"));
    await expect(get(midway, "")).rejects.toThrow();
  });
});

describe("the chat asked for a file of mail", () => {
  const chat = (s = store([mail(0), mail(1)])) => new ChatService(s as any, {} as any, {} as any);
  const call = (c: ChatService, text: string) => (c as any).processToolCalls(text);

  it("knows an export from a rule", () => {
    for (const q of ['extract all details in "Sent" in csv format', "export my inbox", "save these to Excel", "xuất thư đã gửi ra file"]) expect(asksForExport(q), q).toBe(true);
    for (const q of ["move invoices to Finance", "make a rule to move mail with a csv to Reports", "hello"]) expect(asksForExport(q), q).toBe(false);
  });

  it("never proposes a rule for it, without even asking the model", async () => {
    const c = chat();
    const ask = vi.spyOn(c, "chat");
    expect(await c.proposeRule('extract all details in "Sent" in csv format')).toEqual({ proposal: null, message: "" });
    expect(ask).not.toHaveBeenCalled();
  });

  it("gives a link to the folder's mail, by its name or slug", async () => {
    const out = await call(chat(), 'Extracting now!\nTOOL_CALL:exportMail({"folder": "Sent"})');
    expect(out.cleanedContent).toBe("");
    expect(out.results[0]).toMatchObject({ success: true, message: "2 messages from Sent, ready to download as CSV.", data: { download: { url: "/api/v1/export/mail.csv?folder=sent", name: expect.stringMatching(/^missive-sent-.*\.csv$/) } } });
  });

  it("says so when the folder doesn't exist or has nothing", async () => {
    expect((await call(chat(), 'TOOL_CALL:exportMail({"folder": "Outbox"})')).results[0].message).toBe('You have no folder called "Outbox". Your folders: Inbox, Sent.');
    expect((await call(chat(store([])), 'TOOL_CALL:exportMail({"folder": "sent"})')).results[0]).toMatchObject({ success: false, message: "No messages match in Sent, so there's nothing to export." });
  });
});

describe("rule actions the AI makes up", () => {
  const proposal = (actions: unknown) => JSON.stringify({ proposal: { name: "x", description: "y", conditions: [], actions, needsClarification: false }, message: "ok" });
  const propose = async (actions: unknown) => {
    const c = new ChatService({} as any, {} as any, {} as any);
    vi.spyOn(c, "chat").mockResolvedValue(proposal(actions));
    return c.proposeRule("do something with my mail");
  };

  it("are never offered; real ones are", async () => {
    expect(await propose([{ type: "export_to_csv", params: { folder: "sent" } }])).toEqual({ proposal: null, message: "" });
    expect((await propose([{ type: "archive" }, { type: "export_to_csv" }])).proposal).toBeNull();
    expect((await propose([{ type: "archive" }])).proposal?.actions).toEqual([{ type: "archive" }]);
    expect((await propose([{ type: "webhook" }])).message).toContain("webhook");
  });

  it("can't be saved either", () => {
    expect(validateRuleActions([{ type: "export_to_csv" } as any])).toBe('Rules can\'t do "export_to_csv".');
    expect(validateRuleActions([{ type: "archive" }])).toBeNull();
  });

  it("use the folder's slug, or ask when there's no such folder", async () => {
    const ask = async (folder: string) => {
      const c = new ChatService(store([]) as any, {} as any, {} as any);
      vi.spyOn(c, "chat").mockResolvedValue(proposal([{ type: "move_to_folder", params: { folder } }]));
      return (await c.proposeRule("move Stripe mail")).proposal!;
    };
    expect((await ask("Sent")).actions).toEqual([{ type: "move_to_folder", params: { folder: "sent" } }]);
    expect(await ask("Finance")).toMatchObject({ needsClarification: true, clarification: expect.stringContaining('no folder called "Finance"') });
  });
});
