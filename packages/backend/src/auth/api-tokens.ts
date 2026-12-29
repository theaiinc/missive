import { BadRequestException, Body, Controller, Delete, Get, Injectable, NotFoundException, Param, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { createHash, randomBytes } from "node:crypto";
import { CreateApiTokenRequestSchema, type ApiToken, type CreatedApiToken } from "@theaiinc/missive-core";
import { PostgresService } from "../storage/postgres.service";
import { requireSessionUser, requireUser } from "../request-context";

/**
 * Personal API tokens let another app (Simasis) call the API as a user,
 * server to server: `Authorization: Bearer msv_<43 base64url chars>`. Only
 * the SHA-256 of a token is stored; the token is shown once, when created.
 */
export const TOKEN_PREFIX = "msv_";
const DISPLAY_CHARS = 8;
/** last_used_at is written at most this often per token. */
const TOUCH_EVERY_MS = 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * What a token may do: "full", as its owner (but not the session-only routes),
 * or "read": only the read routes an Aegis missive:read token has
 * (aegis-bearer.ts), and revoking itself. Migration 040_api_token_scope.sql.
 * "send" is "read" and sending a new email to one person (migration 043).
 * "admin" reaches only the admin API's hosted-domain and group routes, for
 * the admin command line and MCP server (migration 045, auth.middleware.ts).
 */
export type ApiTokenScope = "full" | "read" | "send" | "admin";
/** A stored scope; one this build doesn't know gets the least, never "full". */
const scopeOf = (v: unknown): ApiTokenScope => (v === "full" || v === "send" || v === "admin" ? v : "read");
export type TokenOwner = { userId: string; scope: ApiTokenScope };

export const generateApiToken = () => `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
export const hashApiToken = (token: string) => createHash("sha256").update(token).digest("hex");
export const displayPrefix = (token: string) => token.slice(TOKEN_PREFIX.length, TOKEN_PREFIX.length + DISPLAY_CHARS);
/** Shaped like a token we issue (so random bearer values never reach the database). */
export const looksLikeApiToken = (value: string) => /^msv_[A-Za-z0-9_-]{43}$/.test(value);

const rowToToken = (r: any): ApiToken => ({
  id: r.id,
  name: r.name,
  prefix: r.prefix,
  createdAt: new Date(r.created_at).toISOString(),
  lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : null,
});

@Injectable()
export class ApiTokensService {
  private readonly touched = new Map<string, number>();

  constructor(private readonly pg: PostgresService) {}

  /** The current user's live tokens (row-level security keeps it to theirs). */
  async list(): Promise<ApiToken[]> {
    const { rows } = await this.pg.query(
      `SELECT id, name, prefix, created_at, last_used_at FROM api_tokens WHERE revoked_at IS NULL ORDER BY created_at DESC`,
    );
    return rows.map(rowToToken);
  }

  /** Creates a token for the current user; the only time the token itself is returned. */
  async create(name: string, scope: ApiTokenScope = "full"): Promise<CreatedApiToken> {
    const token = generateApiToken();
    const { rows } = await this.pg.query(
      `INSERT INTO api_tokens (name, token_hash, prefix, scope) VALUES ($1, $2, $3, $4) RETURNING id, name, prefix, created_at`,
      [name, hashApiToken(token), displayPrefix(token), scope],
    );
    const { lastUsedAt: _, ...created } = rowToToken(rows[0]);
    return { ...created, token };
  }

  /** Revokes one of the current user's tokens; false if they have no such live token. */
  async revoke(id: string): Promise<boolean> {
    if (!UUID.test(id)) return false;
    const { rowCount } = await this.pg.query(`UPDATE api_tokens SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL`, [id]);
    return (rowCount ?? 0) > 0;
  }

  /**
   * Who a bearer token belongs to, or null (unknown, revoked, or malformed).
   * Runs before anyone is signed in, so it reads as the server (systemQuery):
   * the table's row-level security isn't forced for that reason.
   */
  async ownerOf(token: string): Promise<TokenOwner | null> {
    if (!looksLikeApiToken(token)) return null;
    const { rows } = await this.pg.systemQuery(
      `SELECT id, user_id, scope FROM api_tokens WHERE token_hash = $1 AND revoked_at IS NULL`,
      [hashApiToken(token)],
    );
    const row = rows[0];
    if (!row) return null;
    this.touch(row.id);
    return { userId: row.user_id, scope: scopeOf(row.scope) };
  }

  /** The token's owner, or null (see ownerOf). */
  async userIdFor(token: string): Promise<string | null> {
    return (await this.ownerOf(token))?.userId ?? null;
  }

  /**
   * A token revoking itself: how a connected app (Scents) disconnects without
   * a session. False when it was unknown or already revoked.
   */
  async revokeToken(token: string): Promise<boolean> {
    if (!looksLikeApiToken(token)) return false;
    const { rowCount } = await this.pg.systemQuery(
      `UPDATE api_tokens SET revoked_at = NOW() WHERE token_hash = $1 AND revoked_at IS NULL`,
      [hashApiToken(token)],
    );
    return (rowCount ?? 0) > 0;
  }

  /** Best effort and off the request path: records use at most once a minute per token. */
  private touch(id: string) {
    const now = Date.now();
    if (now - (this.touched.get(id) ?? 0) < TOUCH_EVERY_MS) return;
    if (this.touched.size > 1000) this.touched.clear();
    this.touched.set(id, now);
    this.pg
      .systemQuery(`UPDATE api_tokens SET last_used_at = NOW() WHERE id = $1`, [id])
      .catch((e: Error) => console.error(`[api-tokens] couldn't record use: ${e.message}`));
  }
}

/** Token management: signed-in session only, never with an API token. */
@Controller("api/v1/api-tokens")
export class ApiTokensController {
  constructor(private readonly tokens: ApiTokensService) {}

  @Get()
  async list(): Promise<ApiToken[]> {
    requireSessionUser();
    return this.tokens.list();
  }

  @Post()
  async create(@Body() body: unknown): Promise<CreatedApiToken> {
    requireSessionUser();
    const parsed = CreateApiTokenRequestSchema.safeParse(body ?? {});
    if (!parsed.success) throw new BadRequestException("A name of 1 to 100 characters is required");
    return this.tokens.create(parsed.data.name);
  }

  @Delete(":id")
  async revoke(@Param("id") id: string): Promise<{ revoked: true }> {
    requireSessionUser();
    if (!(await this.tokens.revoke(id))) throw new NotFoundException("No such token");
    return { revoked: true };
  }
}

/**
 * DELETE /api/v1/token: the API token this request carries revokes itself
 * (an app's Disconnect). Any token may, a read-only one too (auth.middleware.ts).
 */
export const SELF_REVOKE_PATH = "/api/v1/token";

@Controller("api/v1/token")
export class ApiTokenSelfController {
  constructor(private readonly tokens: ApiTokensService) {}

  @Delete()
  async revokeSelf(@Req() req: Request): Promise<{ revoked: true }> {
    const user = requireUser();
    const bearer = req.headers.authorization?.match(/^Bearer\s+(\S+)\s*$/i)?.[1];
    if (user.via !== "token" || !bearer) throw new BadRequestException("Send the API token to revoke as the Bearer token");
    if (!(await this.tokens.revokeToken(bearer))) throw new NotFoundException("No such token");
    return { revoked: true };
  }
}
