import { BadRequestException, Body, Controller, ForbiddenException, Get, Post, Query, Req, Res } from "@nestjs/common";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";
import { CreateApiTokenRequestSchema } from "@theaiinc/missive-core";
import { ApiTokensService, type ApiTokenScope } from "./api-tokens";
import { decrypt, encrypt, pkceChallenge, seal, unseal } from "./session";
import { requireSessionUser } from "../request-context";
import { UsersService } from "../users.service";

/**
 * Handing a personal API token to Arcana on the person's own computer
 * (`arcana secret import-missive-token`) without copying it by hand.
 *
 * Arcana opens
 *   /api/v1/api-tokens/grant?callback=http://127.0.0.1:51824/callback&state=<s>&app=Arcana&name=Arcana
 * the signed-in person clicks Allow, and the browser is sent to the callback
 * with the token in the URL fragment, which browsers never send to a server;
 * Arcana's loopback page there reads it. The same hand-off as Simasis's
 * token-grant page. Guard rails:
 * - the callback must be Arcana's loopback listener, exactly
 *   http://127.0.0.1:<an Arcana port>/callback, so a token never leaves the
 *   computer it was asked from and no other local program gets one;
 * - only a browser session can grant, never an API token or an Aegis token
 *   (the middleware's SESSION_ONLY routes, and requireSessionUser here): a
 *   token can't mint more of itself. Not signed in: the middleware sends the
 *   browser through the normal sign-in and back to this page;
 * - Allow carries a short-lived signed grant bound to the person, the
 *   callback, the state and the token name, and is a same-origin JSON POST
 *   (the session cookie is SameSite=Lax; a cross-site fetch is refused), so
 *   another site can't mint a token on someone's behalf.
 *
 * The same page also connects a web app on another site (GRANT_CLIENTS, e.g.
 * Scents' "Connect Missive" button), OAuth-style, so the token never passes
 * through the browser:
 *   /api/v1/api-tokens/grant?client=scents&callback=<its exact callback>&state=<s>
 *     &code_challenge=<S256 of its verifier>&code_challenge_method=S256
 * Allow sends the browser to callback?code=<c>&state=<s>; the app's server then
 * POSTs {client_id, code, code_verifier, redirect_uri} to
 * /api/v1/api-tokens/grant/token and gets the token. Guard rails on top of the above:
 * - the callback must be one of that client's own, character for character
 *   (no open redirect, no other path or query);
 * - PKCE (S256) is required: the code is useless without the verifier, which
 *   never leaves the app's server;
 * - the code is the token encrypted under a key only Missive has, for 5
 *   minutes, bound to the client, its callback and the challenge;
 * - the token gets the scope the link asked for (`scope`), if the client may
 *   have it: "read" (search and read mail, nothing else; the default) or
 *   "send" (also send a new email to one person at a time; auth.middleware.ts).
 *   The page says which. It can revoke itself (DELETE /api/v1/token) when the
 *   app disconnects.
 */

/** Web apps that may ask for a token here. Add one only with its exact callbacks (staging and production). */
export type GrantScope = Exclude<ApiTokenScope, "full">;
export type GrantClient = { name: string; scopes: readonly GrantScope[]; callbacks: readonly string[]; does: Partial<Record<GrantScope, string>> };
export const GRANT_CLIENTS: Readonly<Record<string, GrantClient>> = {
  scents: {
    name: "Scents",
    scopes: ["read", "send"],
    callbacks: [
      "https://scents.bugmole.com/api/outreach/missive/callback",
      "https://bugmole-scents-staging.stevetran-dev.workers.dev/api/outreach/missive/callback",
    ],
    does: {
      read: "import the outreach mail you send and the replies and bounces that come back",
      send: "send the outreach emails approved in Scents, and import the replies and bounces that come back",
    },
  },
};
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const CODE_MINUTES = 5;
const CODE_PURPOSE = "api-token-code";
/** The code's own encryption key (session.ts encrypt), never the refresh cookie's. */
const CODE_KEY = "missive-grant-code";
type Code = { purpose: string; client: string; callback: string; challenge: string; token: string; scope: ApiTokenScope; exp: number };

/** The scope a link asked for, when the client may have it: "read" when it doesn't say; null when it isn't allowed. */
export const clientScope = (client: GrantClient, scope: unknown): GrantScope | null =>
  scope === undefined ? "read" : (client.scopes.find((s) => s === scope) ?? null);

/** The client and its callback when the callback is exactly one of the client's own, else null. */
export function clientCallback(clientId: unknown, callback: unknown): { id: string; client: GrantClient; callback: string } | null {
  if (typeof clientId !== "string" || typeof callback !== "string" || !Object.hasOwn(GRANT_CLIENTS, clientId)) return null;
  const client = GRANT_CLIENTS[clientId]!;
  return client.callbacks.includes(callback) ? { id: clientId, client, callback } : null;
}

/** Where a client's browser goes after Allow (a code) or Deny (an error): in the query, for its server. */
export function clientRedirect(callback: string, state: string, params: Record<string, string>): string {
  return `${callback}?${new URLSearchParams({ ...params, state })}`;
}

const sameString = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** Arcana's loopback port for Missive (crates/arcana-cli/src/missive.rs in the Arcana repo). */
export const ARCANA_PORTS = [51824];
const STATE = /^[A-Za-z0-9_-]{16,128}$/;
const APP = /^[\p{L}\p{N} ._-]{1,40}$/u;
const DEFAULT_APP = "Arcana";
const GRANT_MINUTES = 10;
const PURPOSE = "api-token-grant";

type Grant = { purpose: string; userId: string; callback: string; state: string; name: string; exp: number; client?: string; challenge?: string; scope?: GrantScope };

/** The callback when it is Arcana's own loopback listener, else null. */
export function arcanaCallback(callback: unknown): string | null {
  if (typeof callback !== "string") return null;
  const m = /^http:\/\/127\.0\.0\.1:(\d{2,5})\/callback$/.exec(callback);
  return m && ARCANA_PORTS.includes(Number(m[1])) ? callback : null;
}

/**
 * The admin command line's loopback port (packages/admin-cli, `missive-admin
 * login`). With `scope=admin` the loopback page mints an "admin" token instead:
 * only for this callback, and only for someone who is an admin right then.
 */
export const ADMIN_CLI_PORTS = [51825];
const ADMIN_CLI_NAME = "Missive admin CLI";

/** The callback when it is the admin command line's own loopback listener, else null. */
export function adminCliCallback(callback: unknown): string | null {
  if (typeof callback !== "string") return null;
  const m = /^http:\/\/127\.0\.0\.1:(\d{2,5})\/callback$/.exec(callback);
  return m && ADMIN_CLI_PORTS.includes(Number(m[1])) ? callback : null;
}

export const validState = (state: unknown): state is string => typeof state === "string" && STATE.test(state);

/** Where the browser goes after Allow (a token) or Cancel (an error): the fragment never reaches a server. */
export function callbackUrl(callback: string, state: string, fragment: Record<string, string>): string {
  const s = encodeURIComponent(state);
  const f = new URLSearchParams({ ...fragment, state }).toString();
  return `${callback}?state=${s}#${f}`;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title: string, body: string, nonce = ""): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${esc(title)}</title>
<style nonce="${nonce}">
:root{color-scheme:light dark;--bg:#f7f7f8;--fg:#18181b;--muted:#52525b;--card:#fff;--line:#e4e4e7;--accent:#2563eb}
@media (prefers-color-scheme:dark){:root{--bg:#0f0f12;--fg:#f4f4f5;--muted:#a1a1aa;--card:#18181b;--line:#27272a;--accent:#60a5fa}}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,sans-serif;display:grid;place-items:center;min-height:100vh;padding:16px;box-sizing:border-box}
main{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:24px;max-width:440px;width:100%}
h1{font-size:18px;margin:0 0 12px}p{margin:0 0 12px;color:var(--muted)}b{color:var(--fg)}
.row{display:flex;gap:8px;margin-top:16px}button,a.btn{flex:1;font:inherit;padding:10px;border-radius:8px;border:1px solid var(--line);background:transparent;color:var(--fg);cursor:pointer;text-align:center;text-decoration:none}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}
</style></head><body><main>${body}</main></body></html>`;
}

function noStore(res: Response, nonce: string) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader(
    "Content-Security-Policy",
    `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
  );
  res.setHeader("X-Frame-Options", "DENY");
}

@Controller("api/v1/api-tokens/grant")
export class ApiTokenGrantController {
  constructor(
    private readonly tokens: ApiTokensService,
    private readonly users?: UsersService,
  ) {}

  /** Whether the signed-in person administers anything right now. */
  private async isAdmin(userId: string): Promise<boolean> {
    return !!(await this.users?.adminScope(userId));
  }

  /** The confirmation page. Signed out, the middleware has already sent the browser to sign in. */
  @Get()
  ask(
    @Res() res: Response,
    @Query("callback") rawCallback?: string,
    @Query("state") state?: string,
    @Query("app") rawApp?: string,
    @Query("name") rawName?: string,
    @Query("client") clientId?: string,
    @Query("code_challenge") challenge?: string,
    @Query("code_challenge_method") challengeMethod?: string,
    @Query("scope") rawScope?: string,
  ): void | Promise<void> {
    const nonce = randomBytes(16).toString("base64");
    noStore(res, nonce);
    if (clientId !== undefined) return this.askForClient(res, nonce, clientId, rawCallback, state, challenge, challengeMethod, rawScope);
    if (rawScope === "admin") return this.askForAdmin(res, nonce, rawCallback, state, rawName);
    const callback = arcanaCallback(rawCallback);
    const app = rawApp && APP.test(rawApp) ? rawApp : DEFAULT_APP;
    const name = CreateApiTokenRequestSchema.safeParse({ name: rawName ?? app });
    if (!callback || !validState(state) || !name.success) {
      res.status(400).type("html").send(page("Invalid request", "<h1>This link is not valid</h1><p>Start again from the program that opened it.</p>", nonce));
      return;
    }
    const user = requireSessionUser();
    const grant: Grant = {
      purpose: PURPOSE, userId: user.id, callback, state, name: name.data.name, exp: Date.now() + GRANT_MINUTES * 60_000,
    };
    const port = new URL(callback).port;
    const cancel = callbackUrl(callback, state, { error: "access_denied" });
    // JSON.stringify alone doesn't stop "</script>"; the sealed grant is base64url anyway.
    const grantJs = JSON.stringify(seal(grant)).replace(/</g, "\\u003c");
    res.type("html").send(page(`Allow ${app}?`, `<h1>Allow ${esc(app)} to use your Missive account?</h1>
<p><b>${esc(app)}</b> on this computer (port ${esc(port)}) wants a personal API token named <b>${esc(name.data.name)}</b> for <b>${esc(user.email)}</b>.</p>
<p>It can read and act on your mail as you until you revoke it in Settings &rarr; API tokens. Only allow it if you just started this from ${esc(app)}.</p>
<div class="row"><a class="btn" id="deny" href="${esc(cancel)}">Deny</a><button class="primary" id="allow">Allow</button></div>
<p id="m"></p>
<script nonce="${nonce}">
document.getElementById("allow").onclick = async function () {
  this.disabled = true;
  try {
    const r = await fetch("/api/v1/api-tokens/grant", { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin", body: JSON.stringify({ grant: ${grantJs} }) });
    if (!r.ok) throw new Error(String(r.status));
    const { redirect } = await r.json();
    location.replace(redirect);
  } catch (e) {
    this.disabled = false;
    document.getElementById("m").textContent = "That did not work (" + e.message + "). Reload this page and try again.";
  }
};
</script>`, nonce));
  }

  /** The confirmation page for the admin command line: an "admin" token, for admins only. */
  private async askForAdmin(res: Response, nonce: string, rawCallback?: string, state?: string, rawName?: string): Promise<void> {
    const callback = adminCliCallback(rawCallback);
    const name = CreateApiTokenRequestSchema.safeParse({ name: rawName ?? ADMIN_CLI_NAME });
    if (!callback || !validState(state) || !name.success) {
      res.status(400).type("html").send(page("Invalid request", "<h1>This link is not valid</h1><p>Run <b>missive-admin login</b> again.</p>", nonce));
      return;
    }
    const user = requireSessionUser();
    if (!(await this.isAdmin(user.id))) {
      res.status(403).type("html").send(page("Admins only", `<h1>Admins only</h1><p><b>${esc(user.email)}</b> isn't an admin of any organization in Missive.</p>`, nonce));
      return;
    }
    const grant: Grant = {
      purpose: PURPOSE, userId: user.id, callback, state, name: name.data.name, exp: Date.now() + GRANT_MINUTES * 60_000, scope: "admin",
    };
    const port = new URL(callback).port;
    const cancel = callbackUrl(callback, state, { error: "access_denied" });
    const grantJs = JSON.stringify(seal(grant)).replace(/</g, "\\u003c");
    res.type("html").send(page("Allow the Missive admin command line?", `<h1>Allow the Missive admin command line to manage mail hosting as you?</h1>
<p><b>missive-admin</b> on this computer (port ${esc(port)}) wants an admin API token named <b>${esc(name.data.name)}</b> for <b>${esc(user.email)}</b>.</p>
<p>It can list and add hosted domains, and create, change and delete email groups and their members, in the organizations you administer. It can't read or send mail. It works until you revoke it in Settings &rarr; API tokens, or stop being an admin. Only allow it if you just ran <b>missive-admin login</b>.</p>
<div class="row"><a class="btn" id="deny" href="${esc(cancel)}">Deny</a><button class="primary" id="allow">Allow</button></div>
<p id="m"></p>
<script nonce="${nonce}">
document.getElementById("allow").onclick = async function () {
  this.disabled = true;
  try {
    const r = await fetch("/api/v1/api-tokens/grant", { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin", body: JSON.stringify({ grant: ${grantJs} }) });
    if (!r.ok) throw new Error(String(r.status));
    const { redirect } = await r.json();
    location.replace(redirect);
  } catch (e) {
    this.disabled = false;
    document.getElementById("m").textContent = "That did not work (" + e.message + "). Reload this page and try again.";
  }
};
</script>`, nonce));
  }

  /** The confirmation page for a web app in GRANT_CLIENTS. */
  private askForClient(res: Response, nonce: string, clientId: string, rawCallback?: string, state?: string, challenge?: string, method?: string, rawScope?: string): void {
    const found = clientCallback(clientId, rawCallback);
    const scope = found ? clientScope(found.client, rawScope) : null;
    if (!found || !scope || !validState(state) || method !== "S256" || typeof challenge !== "string" || !CHALLENGE.test(challenge)) {
      res.status(400).type("html").send(page("Invalid request", "<h1>This link is not valid</h1><p>Start again from the app that opened it.</p>", nonce));
      return;
    }
    const user = requireSessionUser();
    const { client, callback } = found;
    const grant: Grant = {
      purpose: PURPOSE, userId: user.id, callback, state, name: client.name, exp: Date.now() + GRANT_MINUTES * 60_000, client: found.id, challenge, scope,
    };
    const host = new URL(callback).host;
    const cancel = clientRedirect(callback, state, { error: "access_denied" });
    const grantJs = JSON.stringify(seal(grant)).replace(/</g, "\\u003c");
    const what = scope === "read"
      ? "It can search and read your mail, and nothing else: it can't send, move, delete or change anything."
      : "It can search and read your mail, and send new emails as you from your addresses, to one person at a time. It can't move, delete or change your mail.";
    res.type("html").send(page(`Allow ${client.name}?`, `<h1>Allow ${esc(client.name)} to ${scope === "read" ? "read your Missive mail" : "read your Missive mail and send email as you"}?</h1>
<p><b>${esc(client.name)}</b> at <b>${esc(host)}</b> wants a personal API token named <b>${esc(client.name)}</b> for <b>${esc(user.email)}</b>, to ${esc(client.does[scope] ?? "")}.</p>
<p>${what} It works until you disconnect Missive in ${esc(client.name)} or revoke it in Settings &rarr; API tokens. Only allow it if you just clicked Connect Missive in ${esc(client.name)}.</p>
<div class="row"><a class="btn" id="deny" href="${esc(cancel)}">Deny</a><button class="primary" id="allow">Allow</button></div>
<p id="m"></p>
<script nonce="${nonce}">
document.getElementById("allow").onclick = async function () {
  this.disabled = true;
  try {
    const r = await fetch("/api/v1/api-tokens/grant", { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin", body: JSON.stringify({ grant: ${grantJs} }) });
    if (!r.ok) throw new Error(String(r.status));
    const { redirect } = await r.json();
    location.replace(redirect);
  } catch (e) {
    this.disabled = false;
    document.getElementById("m").textContent = "That did not work (" + e.message + "). Reload this page and try again.";
  }
};
</script>`, nonce));
  }

  /** Allow: creates the token and answers where to send the browser (the token in the fragment). */
  @Post()
  async allow(@Req() req: Request, @Body() body: unknown): Promise<{ redirect: string }> {
    const user = requireSessionUser();
    // Browsers say where a request came from; only this page's own fetch may allow.
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin") throw new ForbiddenException("Not allowed from another site");
    const raw = typeof (body as { grant?: unknown })?.grant === "string" ? (body as { grant: string }).grant : undefined;
    const grant = unseal<Grant>(raw);
    if (!grant) throw new BadRequestException("This request expired. Reload the page and try again.");
    if (grant.client !== undefined) {
      const found = clientCallback(grant.client, grant.callback);
      if (grant.purpose !== PURPOSE || grant.userId !== user.id || !found || !validState(grant.state) || !grant.challenge || !CHALLENGE.test(grant.challenge)) {
        throw new BadRequestException("Invalid grant");
      }
      const scope = clientScope(found.client, grant.scope);
      if (!scope) throw new BadRequestException("Invalid grant");
      const { token } = await this.tokens.create(found.client.name, scope);
      const code: Code = {
        purpose: CODE_PURPOSE, client: found.id, callback: found.callback, challenge: grant.challenge, token, scope,
        exp: Date.now() + CODE_MINUTES * 60_000,
      };
      return { redirect: clientRedirect(found.callback, grant.state, { code: encrypt(code, CODE_KEY) }) };
    }
    if (grant.scope === "admin") {
      const callback = adminCliCallback(grant.callback);
      const name = CreateApiTokenRequestSchema.safeParse({ name: grant.name });
      if (grant.purpose !== PURPOSE || grant.userId !== user.id || !callback || !validState(grant.state) || !name.success) {
        throw new BadRequestException("Invalid grant");
      }
      if (!(await this.isAdmin(user.id))) throw new ForbiddenException("Admins only");
      const { token } = await this.tokens.create(name.data.name, "admin");
      return { redirect: callbackUrl(callback, grant.state, { token }) };
    }
    const callback = arcanaCallback(grant.callback);
    const name = CreateApiTokenRequestSchema.safeParse({ name: grant.name });
    if (grant.purpose !== PURPOSE || grant.userId !== user.id || !callback || !validState(grant.state) || !name.success) {
      throw new BadRequestException("Invalid grant");
    }
    const { token } = await this.tokens.create(name.data.name);
    return { redirect: callbackUrl(callback, grant.state, { token }) };
  }

  /**
   * The app's server trades the code for the token (no session: a public
   * route, auth.middleware.ts). The code alone is useless: it needs the PKCE
   * verifier, the client and the callback it was issued for.
   */
  @Post("token")
  exchange(@Body() body: unknown): { access_token: string; token_type: "bearer"; scope: ApiTokenScope } {
    const b = (body ?? {}) as Record<string, unknown>;
    const str = (k: string) => (typeof b[k] === "string" ? (b[k] as string) : undefined);
    const code = decrypt<Code>(str("code"), CODE_KEY);
    const verifier = str("code_verifier");
    const found = code ? clientCallback(code.client, code.callback) : null;
    if (
      !code || code.purpose !== CODE_PURPOSE || !found || str("client_id") !== code.client || str("redirect_uri") !== code.callback
      || !verifier || !VERIFIER.test(verifier) || !sameString(pkceChallenge(verifier), code.challenge)
    ) {
      throw new BadRequestException({ error: "invalid_grant", message: "The code is wrong, used elsewhere or expired. Connect again." });
    }
    return { access_token: code.token, token_type: "bearer", scope: code.scope };
  }
}
