import { describe, expect, it, vi } from "vitest";

// Signatures are stored as-is here: encryption has its own tests.
vi.mock("../storage/content-crypto", () => ({
  seal: vi.fn(async (_t: string, _c: string, v: string) => v),
  openRows: vi.fn(async (_t: string, rows: unknown[]) => rows),
}));
const sendAsGet = vi.hoisted(() => vi.fn());
vi.mock("googleapis", () => ({ google: { gmail: () => ({ users: { settings: { sendAs: { get: sendAsGet } } } }) } }));

import { SignatureService, cleanSignature } from "../signature.service";

// A Gmail signature as Gmail returns it: the calendar link sits on the word HERE.
const GMAIL = `<div dir="ltr"><div>Happy to show you. Pick a time <a href="https://calendly.com/nhi-yen-bugmole/30min" target="_blank">HERE</a>.</div><div><br></div><div>Nhi Yen</div><div>Delivery @ <b>Bugmole.com</b></div><img src="https://tracker.example/p.gif"><script>alert(1)</script></div>`;

function setup(rows: Array<Record<string, unknown>> = []) {
  const pg = { query: vi.fn(async (sql: string) => (sql.startsWith("SELECT") ? { rows } : { rows: [] })) };
  const store = {
    getByEmail: vi.fn(async () => ({ id: "acct-1", email: "nhi@bugmole.com", status: "active" })),
    createOAuth2Client: () => ({ setCredentials: () => undefined }),
    getValidGmailToken: async () => "token",
  };
  return { pg, store, service: new SignatureService(pg as never, store as never) };
}

describe("signatures keep their links", () => {
  it("returns a Gmail signature with its link, without images or scripts", async () => {
    sendAsGet.mockResolvedValue({ data: { signature: GMAIL } });
    const { service } = setup();
    const sig = await service.get("nhi@bugmole.com");
    expect(sig.source).toBe("gmail");
    expect(sig.html).toContain('<a href="https://calendly.com/nhi-yen-bugmole/30min"');
    expect(sig.html).toMatch(/>HERE<\/a>/);
    expect(sig.html).toContain("<b>Bugmole.com</b>");
    // Gmail's one-<div>-per-line becomes line breaks, with its empty line kept.
    expect(sig.html).toMatch(/HERE<\/a>\.<br><br>Nhi Yen<br>Delivery @ /);
    expect(sig.html).not.toMatch(/<img|<script|alert/);
    // The plain-text form says where the link goes, so a text-only reader still has it.
    expect(sig.text).toContain("HERE [https://calendly.com/nhi-yen-bugmole/30min]");
  });

  it("saves the HTML a signature was edited into, cleaned, with its text", async () => {
    const { service, pg } = setup();
    const saved = await service.save("nhi@bugmole.com", {
      html: '<p>Pick a time <a href="https://calendly.com/x" onclick="steal()">HERE</a></p><p><a href="javascript:alert(1)">bad</a></p>',
    });
    expect(saved.html).toBe('<p style="margin:0 0 14px">Pick a time <a href="https://calendly.com/x" target="_blank" rel="noopener noreferrer">HERE</a></p><p style="margin:0 0 14px">bad</p>');
    expect(saved.text).toContain("HERE [https://calendly.com/x]");
    const [, params] = pg.query.mock.calls.find(([sql]) => sql.startsWith("INSERT"))!;
    expect(params).toEqual([expect.any(String), saved.text, saved.html]);
  });

  it("still takes plain text (older apps), and reads signatures saved before HTML", async () => {
    expect(cleanSignature({ text: "Nhi\r\nBugmole <team>" })).toEqual({ text: "Nhi\nBugmole <team>", html: "<p>Nhi<br>Bugmole &lt;team&gt;</p>" });
    const { service } = setup([{ owner_id: "u", text: "Nhi\nBugmole", html: null }]);
    expect(await service.get("nhi@bugmole.com")).toEqual({ address: "nhi@bugmole.com", text: "Nhi\nBugmole", html: "<p>Nhi<br>Bugmole</p>", source: "missive" });
  });
});
