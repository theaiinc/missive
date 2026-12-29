import { Injectable, NestMiddleware } from "@nestjs/common";
import type { Request, Response, NextFunction } from "express";
import { runAsUser, type RequestUser } from "../request-context";
import { UsersService } from "../users.service";
import { REFRESH_COOKIE, SESSION_COOKIE, cookie, readCookie, unseal, type Session } from "./session";
import { refreshSession } from "./refresh";
import { siteFor } from "./sites";
import { ApiTokensService, SELF_REVOKE_PATH, TOKEN_PREFIX } from "./api-tokens";
import { AEGIS_API_SCOPE, AEGIS_SEND_SCOPE, aegisTokenAllowed, isAegisSendRoute, looksLikeJwt, verifyAegisApiToken } from "./aegis-bearer";

/** Routes that don't need a signed-in user (they check their own credentials). */
const PUBLIC = [/^\/auth\//, /^\/api\/v1\/health$/,
  // A connected app trades its one-time code (and PKCE verifier) for its token, server to server (api-token-grant.ts).
  /^\/api\/v1\/api-tokens\/grant\/token$/, /^\/api\/v1\/inbound$/, /^\/api\/v1\/hooks\/(wecom|zalo)\/[\w-]+$/];

/** Never with a personal API token: managing the tokens themselves, and administration (but see ADMIN_TOKEN_ROUTES). */
const SESSION_ONLY = [/^\/api\/v1\/api-tokens(\/|$)/i, /^\/api\/v1\/admin(\/|$)/i];

const SIGN_IN_REQUIRED = { error: "Sign in required", signIn: "/auth/login" };

/** What a read-only API token may do: what an Aegis missive:read token may, and revoke itself. */
export const readTokenAllowed = (method: string, path: string) =>
  aegisTokenAllowed(method, path, [AEGIS_API_SCOPE]) || (method === "DELETE" && path === SELF_REVOKE_PATH);

/** What a "send" token may do: what a read-only one may, and send a new email (mailbox.controller.ts keeps it to one person, no files). */
export const sendTokenAllowed = (method: string, path: string) =>
  readTokenAllowed(method, path) || (method === "POST" && path === "/api/v1/send");

/**
 * What an "admin" token may do (the admin command line and MCP server,
 * packages/admin-cli): hosted domains and email groups, nothing else, not even
 * reading mail. The handlers still check the owner's admin rights and
 * organizations on every request (admin.controller.ts AdminAccess).
 */
const ADMIN_TOKEN_ROUTES: [string, RegExp][] = [
  ["GET", /^\/api\/v1\/admin\/domains$/],
  ["POST", /^\/api\/v1\/admin\/domains$/],
  ["GET", /^\/api\/v1\/admin\/groups$/],
  ["POST", /^\/api\/v1\/admin\/groups$/],
  ["PATCH", /^\/api\/v1\/admin\/groups\/[^/]+$/],
  ["DELETE", /^\/api\/v1\/admin\/groups\/[^/]+$/],
  ["PUT", /^\/api\/v1\/admin\/groups\/[^/]+\/members\/[^/]+$/],
  ["DELETE", /^\/api\/v1\/admin\/groups\/[^/]+\/members\/[^/]+$/],
];

export const adminTokenAllowed = (method: string, path: string) =>
  ADMIN_TOKEN_ROUTES.some(([m, route]) => m === method && route.test(path)) || (method === "DELETE" && path === SELF_REVOKE_PATH);

/** Pages a browser opens directly (api-token-grant.ts): signed out, sign in and come back instead of a 401. */
const SIGN_IN_PAGES = [/^\/api\/v1\/api-tokens\/grant$/];

/**
 * Every other request needs an Aegis session and runs as that user, which is
 * what scopes its database queries (see PostgresService.query).
 *
 * Or a personal API token (`Authorization: Bearer msv_...`, see api-tokens.ts)
 * for another app calling on the user's behalf: it runs as the token's owner
 * exactly like their session would, except on SESSION_ONLY routes. An unknown
 * or revoked token is refused even if a session cookie came along too.
 *
 * Or an Aegis access token for this API (a JWT, see aegis-bearer.ts), from an
 * app the person connected Missive to through Aegis: read-only, on the GET
 * routes aegis-bearer.ts lists, as the account their Aegis subject signs in to.
 *
 * Local development only: with NODE_ENV not "production", MISSIVE_DEV_USER_EMAIL
 * signs every request in as that email, so the app runs without Aegis.
 */
@Injectable()
export class AuthMiddleware implements NestMiddleware {
  private devUser?: Promise<RequestUser>;
  /** The cookie holds only the user id; email and name come from the database, briefly cached. */
  private readonly cache = new Map<string, { user: RequestUser | null; at: number }>();

  constructor(
    private readonly users: UsersService,
    private readonly apiTokens: ApiTokensService,
  ) {}

  private async userFor(id: string): Promise<RequestUser | null> {
    const hit = this.cache.get(id);
    if (hit && Date.now() - hit.at < 60_000) return hit.user;
    const user = await this.users.byId(id);
    if (this.cache.size > 1000) this.cache.clear();
    this.cache.set(id, { user, at: Date.now() });
    return user;
  }

  async use(req: Request, res: Response, next: NextFunction) {
    const path = req.originalUrl.split("?")[0] ?? "";
    if (PUBLIC.some((p) => p.test(path))) return next();
    // Creating an invitation with the admin token (scripts); the console uses an admin session instead.
    if (path === "/api/v1/admin/mailbox-invites" && req.headers.authorization?.startsWith("Bearer ")) return next();

    const bearer = req.headers.authorization?.match(/^Bearer\s+(\S+)\s*$/i)?.[1];
    if (bearer?.startsWith(TOKEN_PREFIX)) {
      // Session-only routes stay closed to tokens, except the admin routes an "admin" token has (checked below).
      if (SESSION_ONLY.some((p) => p.test(path)) && !adminTokenAllowed(req.method, path)) {
        res.status(403).json({ error: "Not available with an API token" });
        return;
      }
      const token = await this.apiTokens.ownerOf(bearer);
      const owner = token ? await this.userFor(token.userId) : null;
      if (!owner) {
        res.status(401).json(SIGN_IN_REQUIRED);
        return;
      }
      // An admin token: hosted domains and groups only. Any other token: never the admin API.
      if (token!.scope === "admin" && !adminTokenAllowed(req.method, path)) {
        res.status(403).json({ error: "This token can only manage hosted domains and groups" });
        return;
      }
      if (token!.scope !== "admin" && SESSION_ONLY.some((p) => p.test(path))) {
        res.status(403).json({ error: "Not available with an API token" });
        return;
      }
      // A read-only token (an app connected through the grant page): reading, and revoking itself.
      if (token!.scope === "read" && !readTokenAllowed(req.method, path)) {
        res.status(403).json({ error: "This token can only read mail" });
        return;
      }
      if (token!.scope === "send" && !sendTokenAllowed(req.method, path)) {
        res.status(403).json({ error: "This token can only read mail and send new email" });
        return;
      }
      return runAsUser({ ...owner, via: "token", tokenScope: token!.scope }, () => next());
    }
    if (bearer && looksLikeJwt(bearer)) {
      if (!aegisTokenAllowed(req.method, path, [AEGIS_API_SCOPE, AEGIS_SEND_SCOPE])) {
        res.status(403).json({ error: "Not available with an Aegis token" });
        return;
      }
      let userId: string | null = null;
      let scopes: string[] = [];
      try {
        const verified = await verifyAegisApiToken(bearer);
        scopes = verified.scopes;
        userId = await this.users.idForAegisSub(verified.sub);
      } catch {
        userId = null;
      }
      if (userId && !aegisTokenAllowed(req.method, path, scopes)) {
        res.status(403).json({
          error: isAegisSendRoute(req.method, path)
            ? "This connection can only read mail. Reconnect Missive and allow it to send replies."
            : "Not available with an Aegis token",
        });
        return;
      }
      const owner = userId ? await this.userFor(userId) : null;
      if (!owner) {
        res.status(401).json(SIGN_IN_REQUIRED);
        return;
      }
      return runAsUser({ ...owner, via: "aegis" }, () => next());
    }

    const session = unseal<Session>(readCookie(req.headers.cookie, SESSION_COOKIE));
    let user: RequestUser | null = session ? await this.userFor(session.userId) : null;

    // The session ran out but Aegis's refresh token is still here: renew it (refresh.ts).
    if (!session && readCookie(req.headers.cookie, REFRESH_COOKIE)) {
      const refreshed = await refreshSession(req.headers.cookie, siteFor(req), this.users);
      if (refreshed && "clear" in refreshed) {
        res.append("set-cookie", cookie(REFRESH_COOKIE, "", 0));
      } else if (refreshed) {
        for (const c of refreshed.cookies) res.append("set-cookie", c);
        this.cache.delete(refreshed.userId);
        user = await this.userFor(refreshed.userId);
      }
    }

    const devEmail = process.env.MISSIVE_DEV_USER_EMAIL;
    if (!user && devEmail && process.env.NODE_ENV !== "production") {
      this.devUser ??= this.users.signIn(`dev:${devEmail}`, devEmail, "Local developer");
      user = await this.devUser;
    }
    if (!user) {
      if (req.method === "GET" && SIGN_IN_PAGES.some((p) => p.test(path))) {
        res.redirect(302, `/auth/login?returnTo=${encodeURIComponent(req.originalUrl)}`);
        return;
      }
      res.status(401).json(SIGN_IN_REQUIRED);
      return;
    }
    runAsUser({ ...user, via: "session" }, () => next());
  }
}
