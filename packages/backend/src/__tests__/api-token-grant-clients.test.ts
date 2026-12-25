import { beforeEach, describe, expect, it, vi } from "vitest";
import { BadRequestException, NotFoundException } from "@nestjs/common";
import { createHash } from "node:crypto";
import { ApiTokenGrantController, GRANT_CLIENTS, clientCallback, clientRedirect, clientScope } from "../auth/api-token-grant";
import { ApiTokenSelfController, ApiTokensService } from "../auth/api-tokens";
import { AuthMiddleware, readTokenAllowed, sendTokenAllowed } from "../auth/auth.middleware";
import { decrypt, encrypt } from "../auth/session";
import { currentUser, runAsUser, type RequestUser } from "../request-context";
import { MailboxController } from "../mailbox.controller";

// Web apps connecting Missive through the grant page (GRANT_CLIENTS): Scents' "Connect Missive" button.
const ALICE: RequestUser = { id: "11111111-1111-4111-8111-111111111111", email: "alice@example.com", name: "Alice" };
const BOB: RequestUser = { id: "22222222-2222-4222-8222-222222222222", email: "bob@example.com", name: "Bob" };
const PROD = "https://scents.bugmole.com/api/outreach/missive/callback";
const STAGING = "https://bugmole-scents-staging.stevetran-dev.workers.dev/api/outreach/missive/callback";
const STATE = "abcdefghijklmnopqrstuvwxyz012345";
const VERIFIER = "v".repeat(20) + "erifier-with-enough-entropy-0123456789";
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const TOKEN = `msv_${"B".repeat(43)}`;

const asSession = <T>(fn: () => T, user = ALICE) => runAsUser({ ...user, via: "session" }, fn);

beforeEach(() => {
  process.env.SESSION_SECRET = "x".repeat(40);
});

function setup() {
  const created: { name: string; scope: string; userId: string }[] = [];
  const service = {
    create: vi.fn(async (name: string, scope = "full") => {
      const { requireUser } = await import("../request-context");
      created.push({ name, scope, userId: requireUser().id });
      return { id: "t1", name, prefix: "BBBBBBBB", createdAt: new Date().toISOString(), token: TOKEN };
    }),
  } as unknown as ApiTokensService;
  return { controller: new ApiTokenGrantController(service), created };
}

function fakeRes() {
  const out = { status: 200, body: "", headers: {} as Record<string, string>, redirect: "" };
  const res: any = {
    setHeader: (k: string, v: string) => ((out.headers[k.toLowerCase()] = v), res),
    status: (s: number) => ((out.status = s), res),
    type: () => res,
    send: (b: string) => ((out.body = b), res),
    json: (b: unknown) => ((out.body = JSON.stringify(b)), res),
    redirect: (s: number, url: string) => ((out.status = s), (out.redirect = url), res),
  };
  return { res, out };
}

const grantFrom = (html: string) => JSON.parse(/grant: ("[^"]+")/.exec(html)![1]!) as string;
const ask = (controller: ApiTokenGrantController, callback = PROD, state: string | undefined = STATE, challenge: string | undefined = CHALLENGE, method: string | undefined = "S256", client = "scents", user = ALICE, scope?: string) => {
  const { res, out } = fakeRes();
  asSession(() => controller.ask(res, callback, state, "Evil", "Evil", client, challenge, method, scope), user);
  return out;
};
const sameOrigin = { headers: { "sec-fetch-site": "same-origin" } } as any;

/** Through the page and Allow, to the code on the callback. */
async function codeFor(controller: ApiTokenGrantController, callback = PROD): Promise<string> {
  const { redirect } = await asSession(() => controller.allow(sameOrigin, { grant: grantFrom(ask(controller, callback).body) }));
  return new URL(redirect).searchParams.get("code")!;
}

describe("clientCallback", () => {
  it("accepts only a client's own callbacks, exactly", () => {
    expect(clientCallback("scents", PROD)?.callback).toBe(PROD);
    expect(clientCallback("scents", STAGING)?.callback).toBe(STAGING);
    for (const [client, bad] of [
      ["scents", "https://scents.bugmole.com/api/outreach/missive/callback/"],
      ["scents", "https://scents.bugmole.com/api/outreach/missive/callback?next=https://evil.example"],
      ["scents", "https://scents.bugmole.com.evil.example/api/outreach/missive/callback"],
      ["scents", "http://scents.bugmole.com/api/outreach/missive/callback"],
      ["scents", "https://scents.bugmole.com/other"],
      ["scents", "https://evil.example/api/outreach/missive/callback"],
      ["scents", "http://127.0.0.1:51824/callback"],
      ["arcana", PROD],
      ["toString", PROD],
      ["__proto__", PROD],
      [undefined, PROD],
      ["scents", undefined],
    ] as const) {
      expect(clientCallback(client, bad), `${client} ${bad}`).toBeNull();
    }
  });

  it("lets Scents ask to read or to send, reads by default, and never gives full access", () => {
    const scents = GRANT_CLIENTS.scents!;
    expect(scents).toMatchObject({ name: "Scents", scopes: ["read", "send"] });
    expect(clientScope(scents, undefined)).toBe("read");
    expect(clientScope(scents, "send")).toBe("send");
    for (const bad of ["full", "", "admin", ["send"], null]) expect(clientScope(scents, bad), String(bad)).toBeNull();
    expect(clientScope({ ...scents, scopes: ["read"] }, "send")).toBeNull();
  });
});

describe("GET /api/v1/api-tokens/grant?client=scents", () => {
  it("names Scents, its site and the account, says it only reads, and denies to the callback's query", () => {
    const { controller } = setup();
    const out = ask(controller);
    expect(out.status).toBe(200);
    expect(out.body).toContain("Allow Scents to read your Missive mail?");
    expect(out.body).toContain("<b>scents.bugmole.com</b>");
    expect(out.body).toContain("alice@example.com");
    expect(out.body).toContain("can't send, move, delete");
    expect(out.body).not.toContain("Evil"); // the app and name come from GRANT_CLIENTS, not the link
    expect(out.body).toContain(`href="${PROD}?error=access_denied&#38;state=${STATE}"`);
    expect(out.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
  });

  it("refuses another callback, a missing or plain PKCE challenge, a bad state or an unknown client", () => {
    const { controller } = setup();
    for (const [callback, state, challenge, method, client] of [
      ["https://evil.example/cb", STATE, CHALLENGE, "S256", "scents"],
      [PROD, STATE, "", "S256", "scents"],
      [PROD, STATE, CHALLENGE, "plain", "scents"],
      [PROD, STATE, CHALLENGE, "", "scents"],
      [PROD, STATE, "short", "S256", "scents"],
      [PROD, "short", CHALLENGE, "S256", "scents"],
      [PROD, STATE, CHALLENGE, "S256", "nobody"],
    ] as const) {
      const out = ask(controller, callback, state, challenge, method, client);
      expect(out.status, `${callback} ${challenge} ${method} ${client}`).toBe(400);
      expect(out.body).not.toContain("grant:");
    }
  });
});

describe("Allow and the code exchange", () => {
  const exchange = (controller: ApiTokenGrantController, code: string, extra: Record<string, unknown> = {}) =>
    controller.exchange({ client_id: "scents", code, code_verifier: VERIFIER, redirect_uri: PROD, ...extra });

  it("makes a read-only token named Scents, and sends only an encrypted code to the callback", async () => {
    const { controller, created } = setup();
    const { redirect } = await asSession(() => controller.allow(sameOrigin, { grant: grantFrom(ask(controller).body) }));
    expect(created).toEqual([{ name: "Scents", scope: "read", userId: ALICE.id }]);
    const url = new URL(redirect);
    expect(`${url.origin}${url.pathname}`).toBe(PROD);
    expect(url.searchParams.get("state")).toBe(STATE);
    expect(url.hash).toBe("");
    expect(redirect).not.toContain("msv_");
    // Not readable as a refresh cookie (its own key).
    expect(decrypt(url.searchParams.get("code")!)).toBeNull();
    expect(exchange(controller, url.searchParams.get("code")!)).toEqual({ access_token: TOKEN, token_type: "bearer", scope: "read" });
  });

  it("refuses a wrong verifier, client or callback, a forged or expired code, and a refresh cookie", async () => {
    const { controller } = setup();
    const code = await codeFor(controller);
    for (const extra of [
      { code_verifier: VERIFIER.replace("v", "w") },
      { code_verifier: undefined },
      { code_verifier: "x" },
      { client_id: "arcana" },
      { redirect_uri: STAGING },
      { code: code.slice(0, -2) + "AA" },
      { code: undefined },
      { code: encrypt({ purpose: "api-token-code", client: "scents", callback: PROD, challenge: CHALLENGE, token: TOKEN, scope: "read", exp: Date.now() - 1 }, "missive-grant-code") },
      { code: encrypt({ purpose: "api-token-code", client: "scents", callback: PROD, challenge: CHALLENGE, token: TOKEN, scope: "read", exp: Date.now() + 60_000 }) },
      { code: encrypt({ purpose: "other", client: "scents", callback: PROD, challenge: CHALLENGE, token: TOKEN, scope: "read", exp: Date.now() + 60_000 }, "missive-grant-code") },
    ]) {
      expect(() => exchange(controller, code, extra), JSON.stringify(extra).slice(0, 80)).toThrow(BadRequestException);
    }
  });

  it("keeps a code to the callback it was made for", async () => {
    const { controller } = setup();
    const code = await codeFor(controller, STAGING);
    expect(() => exchange(controller, code)).toThrow(BadRequestException);
    expect(exchange(controller, code, { redirect_uri: STAGING }).access_token).toBe(TOKEN);
  });

  it("refuses someone else's grant, or a grant moved between the Arcana and app flows", async () => {
    const { controller, created } = setup();
    const grant = grantFrom(ask(controller).body);
    await expect(asSession(() => controller.allow(sameOrigin, { grant }), BOB)).rejects.toBeInstanceOf(BadRequestException);
    expect(created).toEqual([]);
  });

  it("puts the error and state in the query", () => {
    expect(clientRedirect(PROD, STATE, { error: "access_denied" })).toBe(`${PROD}?error=access_denied&state=${STATE}`);
  });
});

describe("read-only tokens and revoking", () => {
  it("reach only the read routes, and revoking themselves", () => {
    expect(readTokenAllowed("GET", "/api/v1/search")).toBe(true);
    expect(readTokenAllowed("GET", "/api/v1/me")).toBe(true);
    expect(readTokenAllowed("DELETE", "/api/v1/token")).toBe(true);
    for (const [method, path] of [["POST", "/api/v1/send"], ["POST", "/api/v1/reply"], ["GET", "/api/v1/folders"], ["DELETE", "/api/v1/missive/x"], ["GET", "/api/v1/api-tokens"], ["GET", "/api/v1/token"]]) {
      expect(readTokenAllowed(method!, path!), `${method} ${path}`).toBe(false);
    }
  });

  function middleware(scope: "read" | "full") {
    const users = { byId: vi.fn(async (id: string) => (id === ALICE.id ? ALICE : null)), signIn: vi.fn() } as any;
    const apiTokens = { ownerOf: vi.fn(async (t: string) => (t === TOKEN ? { userId: ALICE.id, scope } : null)) } as any;
    return new AuthMiddleware(users, apiTokens);
  }
  async function call(m: AuthMiddleware, method: string, path: string, token = TOKEN) {
    let status = 200;
    let ranAs: RequestUser | null = null;
    const res = { status: (s: number) => ((status = s), res), json: () => res } as any;
    await m.use({ method, originalUrl: path, headers: { authorization: `Bearer ${token}` } } as any, res, () => {
      ranAs = currentUser() ?? null;
    });
    return { status, ranAs: ranAs as RequestUser | null };
  }

  it("a read token searches as its owner but can't send; a full token still can", async () => {
    expect(await call(middleware("read"), "GET", "/api/v1/search?folder=sent")).toMatchObject({ status: 200, ranAs: { id: ALICE.id, via: "token" } });
    expect(await call(middleware("read"), "POST", "/api/v1/send")).toMatchObject({ status: 403, ranAs: null });
    expect(await call(middleware("read"), "DELETE", "/api/v1/token")).toMatchObject({ status: 200 });
    expect(await call(middleware("full"), "POST", "/api/v1/send")).toMatchObject({ status: 200 });
    expect(await call(middleware("read"), "GET", "/api/v1/search", `msv_${"C".repeat(43)}`)).toMatchObject({ status: 401 });
  });

  it("the code exchange needs no sign-in", async () => {
    const m = new AuthMiddleware({ byId: vi.fn(), signIn: vi.fn() } as any, { ownerOf: vi.fn() } as any);
    let ran = false;
    await m.use({ method: "POST", originalUrl: "/api/v1/api-tokens/grant/token", headers: {} } as any, {} as any, () => { ran = true; });
    expect(ran).toBe(true);
  });

  it("DELETE /api/v1/token revokes the token the request carries, only with that token", async () => {
    const revokeToken = vi.fn(async (t: string) => t === TOKEN);
    const controller = new ApiTokenSelfController({ revokeToken } as any);
    const req = (token: string) => ({ headers: { authorization: `Bearer ${token}` } }) as any;
    await expect(runAsUser({ ...ALICE, via: "token" }, () => controller.revokeSelf(req(TOKEN)))).resolves.toEqual({ revoked: true });
    expect(revokeToken).toHaveBeenCalledWith(TOKEN);
    await expect(runAsUser({ ...ALICE, via: "token" }, () => controller.revokeSelf(req(`msv_${"C".repeat(43)}`)))).rejects.toBeInstanceOf(NotFoundException);
    await expect(runAsUser({ ...ALICE, via: "session" }, () => controller.revokeSelf({ headers: {} } as any))).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe("the send scope", () => {
  const page = (scope?: string) => ask(setup().controller, PROD, STATE, CHALLENGE, "S256", "scents", ALICE, scope);

  it("says on the page that the app can send, and refuses a scope it can't have", () => {
    const out = page("send");
    expect(out.status).toBe(200);
    expect(out.body).toContain("read your Missive mail and send email as you?");
    expect(out.body).toContain("to one person at a time");
    expect(out.body).not.toContain("can't send");
    for (const bad of ["full", "admin", ""]) expect(page(bad).status, bad).toBe(400);
  });

  it("makes the token with the scope the page showed", async () => {
    const { controller, created } = setup();
    const { redirect } = await asSession(() => controller.allow(sameOrigin, { grant: grantFrom(ask(controller, PROD, STATE, CHALLENGE, "S256", "scents", ALICE, "send").body) }));
    expect(created).toEqual([{ name: "Scents", scope: "send", userId: ALICE.id }]);
    const code = new URL(redirect).searchParams.get("code")!;
    expect(controller.exchange({ client_id: "scents", code, code_verifier: VERIFIER, redirect_uri: PROD })).toMatchObject({ scope: "send" });
  });

  it("allows reading, sending and revoking itself, nothing else", () => {
    expect(sendTokenAllowed("GET", "/api/v1/search")).toBe(true);
    expect(sendTokenAllowed("POST", "/api/v1/send")).toBe(true);
    expect(sendTokenAllowed("DELETE", "/api/v1/token")).toBe(true);
    for (const [m, p] of [["POST", "/api/v1/send/x"], ["GET", "/api/v1/send"], ["POST", "/api/v1/reply"], ["DELETE", "/api/v1/missive/1"], ["POST", "/api/v1/api-tokens"], ["POST", "/api/v1/mailboxes"]] as const) {
      expect(sendTokenAllowed(m, p), `${m} ${p}`).toBe(false);
    }
    expect(readTokenAllowed("POST", "/api/v1/send")).toBe(false);
  });

  it("sends to one person, with no copies, files, reply or read receipt; other sign-ins aren't limited", async () => {
    const sent: unknown[] = [];
    const mail = { send: vi.fn(async (m: unknown) => (sent.push(m), { id: "m1", threadId: "t1" })) };
    const mailbox = new MailboxController(mail as any, {} as any, {} as any, { account: async () => null } as any);
    const base = { from: "alice@mail.example.com", to: ["lan@acme.io"], subject: "Hi", html: "<p>Hello <strong>there</strong></p>" };
    const as = (tokenScope: RequestUser["tokenScope"], body: Record<string, unknown>) => runAsUser({ ...ALICE, via: "token", tokenScope }, () => mailbox.send(body));
    await expect(as("send", base)).resolves.toEqual({ id: "m1", threadId: "t1" });
    for (const extra of [{ to: ["a@x.io", "b@x.io"] }, { cc: ["b@x.io"] }, { bcc: ["b@x.io"] }, { replyTo: "m0" }, { readReceipt: true }, { attachments: [{ filename: "a.txt", mimeType: "text/plain", content: "YQ==" }] }]) {
      await expect(as("send", { ...base, ...extra }), JSON.stringify(extra)).rejects.toThrow("one person");
    }
    expect(sent).toHaveLength(1);
    await expect(as("full", { ...base, cc: ["b@x.io"] })).resolves.toBeTruthy();
  });
});
