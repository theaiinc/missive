import { trackSocial } from "./argus";

/**
 * TikTok API for Business (Accounts API) and its OAuth for the social inbox
 * (Phase 6: an organic TikTok Business Account's comments). Every call goes
 * through trackSocial("tiktok") (Argus).
 *
 * Base https://business-api.tiktok.com/open_api/v1.3. Responses are
 * `{code, message, request_id, data}` and come back as HTTP 200 even when they
 * failed, so `code !== 0` is the error. GET parameters go in the query (arrays
 * as JSON); POST bodies are JSON.
 *
 * Comments only. TikTok's Business Messaging API (DMs) exists but is a gated
 * beta (an intake form and a Data Security & Privacy review; not offered to
 * accounts registered in the EEA, Switzerland or the UK), so DMs are not
 * built: https://business-api.tiktok.com/portal/docs/business-messaging-api/v1.3
 *
 * Tokens travel only in the Access-Token header (API calls) or the JSON body
 * (the token endpoints), never in a URL, a log line or an error; the app
 * secret only in those bodies (and the app-level webhook subscription's body).
 *
 * Docs (researched 2026-12-05):
 *   auth        https://business-api.tiktok.com/portal/docs/accounts-api-authentication/v1.3
 *   comments    https://business-api.tiktok.com/portal/docs/manage-comments-on-owned-tiktok-videos/v1.3
 *   webhook     https://business-api.tiktok.com/portal/docs/comment-update-event/v1.3
 */

const API = "https://business-api.tiktok.com/open_api/v1.3";
/**
 * The TikTok account holder authorization page. UNVERIFIED: the developer
 * portal shows each app its own "authorization URL"; TIKTOK_AUTH_URL takes
 * that one verbatim (Missive adds state, and redirect_uri if it's missing).
 */
export const TIKTOK_DEFAULT_AUTH_URL = "https://www.tiktok.com/v2/auth/authorize/";

/**
 * The scopes asked for: the account's basic info (name), its video list (to
 * find comments to poll), reading comments (also what the comment webhook
 * needs) and managing them (reply, hide, delete, like). In the developer app
 * these are the TikTok Accounts > Business Comment (and Business Content)
 * permissions. TIKTOK_SCOPES overrides (comma or space separated).
 */
export const TIKTOK_DEFAULT_SCOPES = ["user.info.basic", "video.list", "comment.list", "comment.list.manage"];

export function tiktokScopes(): string[] {
  const custom = process.env.TIKTOK_SCOPES?.split(/[\s,]+/).filter((s) => /^[\w.]{1,64}$/.test(s));
  return custom?.length ? custom : TIKTOK_DEFAULT_SCOPES;
}

/** Granted scopes from a token answer (comma separated; spaces handled too). */
export const tiktokGrantedScopes = (scope: string | undefined): string[] => (scope ?? "").split(/[\s,]+/).filter(Boolean);

/** A reply's text limit, from the reply endpoint's docs (the reference read 1,200 characters). */
export const TT_COMMENT_MAX_CHARS = 1200;

export type TikTokOAuthConfig = { appId: string; secret: string; redirectUri: string };

/**
 * The developer app (TIKTOK_APP_ID / TIKTOK_APP_SECRET); null until both are set.
 * The redirect URL must be registered as a "TikTok account holder redirect
 * URL": https only, no query, no port, ending in "/" (hence the trailing slash).
 */
export function tiktokOAuthConfig(): TikTokOAuthConfig | null {
  const appId = process.env.TIKTOK_APP_ID?.trim();
  const secret = process.env.TIKTOK_APP_SECRET?.trim();
  if (!appId || !secret) return null;
  const base = (process.env.APP_URL ?? "").replace(/\/$/, "");
  return { appId, secret, redirectUri: process.env.TIKTOK_REDIRECT_URI?.trim() || `${base}/api/v1/social/tiktok/callback/` };
}

/** Where the app-level comment webhook points (TIKTOK_WEBHOOK_URL); null: comments are polled only. */
export function tiktokWebhookConfig(): { url: string } | null {
  const url = process.env.TIKTOK_WEBHOOK_URL?.trim();
  return url && /^https:\/\/[^\s?#]{1,500}$/.test(url) ? { url } : null;
}

/** The consent page for a TikTok business account (UNVERIFIED format: see TIKTOK_DEFAULT_AUTH_URL). */
export function tiktokAuthUrl(config: TikTokOAuthConfig, state: string, scopes: string[] = tiktokScopes()): string {
  const custom = process.env.TIKTOK_AUTH_URL?.trim();
  if (custom && /^https:\/\//.test(custom)) {
    const u = new URL(custom);
    u.searchParams.set("state", state);
    if (!u.searchParams.has("redirect_uri")) u.searchParams.set("redirect_uri", config.redirectUri);
    return u.toString();
  }
  const u = new URL(TIKTOK_DEFAULT_AUTH_URL);
  u.searchParams.set("client_key", config.appId);
  u.searchParams.set("scope", scopes.join(","));
  u.searchParams.set("response_type", "code");
  u.searchParams.set("redirect_uri", config.redirectUri);
  u.searchParams.set("state", state);
  return u.toString();
}

export type TikTokErrorKind = "auth" | "rate_limit" | "transient" | "policy" | "invalid";

export class TikTokApiError extends Error {
  /** For Argus (failureOf reads `status`): 401 auth, 429 rate limits, 5xx outages, 400 otherwise. */
  readonly status: number;
  readonly retryAt?: number;
  constructor(
    message: string,
    /** TikTok's return code (or the HTTP status when there was no answer): the outbox's error code. */
    readonly code: string,
    readonly kind: TikTokErrorKind,
    readonly httpStatus = 200,
    retryAt?: number,
  ) {
    super(message);
    this.name = "TikTokApiError";
    this.status = kind === "auth" ? 401 : kind === "rate_limit" ? 429 : kind === "transient" ? (httpStatus >= 500 ? httpStatus : 503) : httpStatus >= 400 ? httpStatus : 400;
    if (retryAt !== undefined) this.retryAt = retryAt;
  }
}

/**
 * What to do about a TikTok error. The numeric return codes are listed at
 * https://ads.tiktok.com/marketing_api/docs?id=1737172488964097 (a page that
 * didn't render for research): 40100 is the rate limit and 40104/40105 an
 * empty, wrong or revoked access token (seen in TikTok's answers and vendors'
 * docs; UNVERIFIED against the official table), 5xxxx are TikTok's own
 * failures, 40001 is "no permission". The message is checked too: anything
 * about the access or refresh token being invalid or expired means a reconnect.
 */
export function classifyTikTokError(code: number | undefined, message: string | undefined, httpStatus = 200): TikTokErrorKind {
  if (httpStatus === 401) return "auth";
  if (httpStatus === 429 || code === 40100) return "rate_limit";
  if (httpStatus >= 500 || (code !== undefined && code >= 50000 && code < 60000)) return "transient";
  if (code === 40104 || code === 40105 || /(access|refresh)[_ ]token.*(invalid|incorrect|expired|revoked|empty)|(invalid|expired)[_ ](access|refresh)?[_ ]?token/i.test(message ?? "")) return "auth";
  if (code === 40001 || httpStatus === 403 || httpStatus === 404) return "policy";
  return "invalid";
}

/**
 * JSON with TikTok's 64-bit ids kept exact: a number of 16+ digits under a key
 * ending in "_id" (or `cursor`) becomes a string before parsing (the webhook's
 * ids are documented as numbers larger than 2^53; the API's as strings).
 */
export function parseTikTokJson(text: string): any {
  return JSON.parse(text.replace(/("(?:\w*_id|item_id|cursor)"\s*:\s*)(-?\d{16,})(?=\s*[,}\]])/g, '$1"$2"'));
}

type Fetch = typeof fetch;

/** What the token endpoints answer (data). */
export type TikTokTokens = {
  access_token: string;
  /** Seconds (a day). */
  expires_in?: number;
  /** The business account's id: business_id in every call, user_openid in webhooks. */
  open_id: string;
  refresh_token?: string;
  /** Seconds left (a year from the first grant; refreshing doesn't extend it). */
  refresh_token_expires_in?: number;
  scope?: string;
};

async function post<T>(path: string, body: Record<string, unknown>, fetchImpl: Fetch, headers: Record<string, string> = {}): Promise<T> {
  const response = await fetchImpl(`${API}/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  return answer<T>(response, path);
}

async function answer<T>(response: Response, path: string): Promise<T> {
  const text = await response.text().catch(() => "");
  let json: { code?: number; message?: string; data?: T } | null = null;
  try {
    json = text ? parseTikTokJson(text) : null;
  } catch {
    json = null;
  }
  const code = typeof json?.code === "number" ? json.code : undefined;
  if (!response.ok || code !== 0) {
    const kind = classifyTikTokError(code, json?.message, response.ok ? 200 : response.status);
    const after = Number(response.headers.get("retry-after"));
    const retryAt = kind === "rate_limit" ? Date.now() + (Number.isFinite(after) && after > 0 ? after * 1000 : 60_000) : undefined;
    const endpoint = path.replace(/\/$/, "").split("/").slice(-2).join("/");
    throw new TikTokApiError(`TikTok ${endpoint}: ${String(json?.message ?? `HTTP ${response.status}`).slice(0, 200)}`, String(code ?? response.status), kind, response.status, retryAt);
  }
  return (json?.data ?? {}) as T;
}

/** Token calls: a refused grant (a used or expired auth_code, an expired refresh token) is an auth failure. */
async function tokenCall(path: string, body: Record<string, string>, fetchImpl: Fetch): Promise<TikTokTokens> {
  return trackSocial("tiktok", async () => {
    try {
      const data = await post<Partial<TikTokTokens>>(path, body, fetchImpl);
      if (!data.access_token || !data.open_id) throw new TikTokApiError("TikTok sign-in: no access token in the answer", "no_token", "auth");
      return data as TikTokTokens;
    } catch (e) {
      if (e instanceof TikTokApiError && (e.kind === "invalid" || e.kind === "policy")) throw new TikTokApiError(e.message.replace(/^TikTok [^:]+/, "TikTok sign-in"), e.code, "auth", e.httpStatus);
      throw e;
    }
  });
}

/** Trades the consent page's auth_code (10 minutes, single use) for tokens. */
export function exchangeTikTokCode(config: TikTokOAuthConfig, authCode: string, fetchImpl: Fetch = fetch): Promise<TikTokTokens> {
  return tokenCall("tt_user/oauth2/token/", { client_id: config.appId, client_secret: config.secret, grant_type: "authorization_code", auth_code: authCode, redirect_uri: config.redirectUri }, fetchImpl);
}

/** A new access token (a day) and a new refresh token (store it: the old one may stop working). */
export function refreshTikTokToken(config: TikTokOAuthConfig, refreshToken: string, fetchImpl: Fetch = fetch): Promise<TikTokTokens> {
  return tokenCall("tt_user/oauth2/refresh_token/", { client_id: config.appId, client_secret: config.secret, grant_type: "refresh_token", refresh_token: refreshToken }, fetchImpl);
}

/** Revokes a grant (disconnecting). */
export async function revokeTikTokToken(config: TikTokOAuthConfig, accessToken: string, fetchImpl: Fetch = fetch): Promise<void> {
  await trackSocial("tiktok", () => post("tt_user/oauth2/revoke/", { client_id: config.appId, client_secret: config.secret, access_token: accessToken }, fetchImpl));
}

/**
 * Subscribes the app (not an account: no user token) to COMMENT events at
 * `callbackUrl`, for every post of every account that authorized
 * comment.list (item_list left out). Idempotent: it updates the app's one
 * COMMENT subscription.
 */
export async function subscribeTikTokWebhook(config: TikTokOAuthConfig, callbackUrl: string, fetchImpl: Fetch = fetch): Promise<void> {
  await trackSocial("tiktok", () => post("business/webhook/update/", { app_id: config.appId, secret: config.secret, event_type: "COMMENT", callback_url: callbackUrl }, fetchImpl));
}

// ── Resources (the fields we read) ──

export type TtComment = {
  comment_id: string;
  video_id?: string;
  /** Replies only: the comment it answers. */
  parent_comment_id?: string;
  /** The commenter's stable id for this app (user_id is deprecated). */
  unique_identifier?: string;
  user_id?: string;
  /** Unix seconds, as a string or a number. */
  create_time?: string | number;
  text?: string;
  likes?: number;
  replies?: number;
  /** Written by the business account itself. */
  owner?: boolean;
  liked?: boolean;
  pinned?: boolean;
  /** PUBLIC, or hidden (by the account or TikTok's moderation). */
  status?: string;
  username?: string;
  display_name?: string;
  profile_image?: string;
  image_url?: string;
};

/** A video (UNVERIFIED field names: item_id is documented, the rest from the video list's reference). */
export type TtVideo = { item_id: string; create_time?: string | number; caption?: string; video_description?: string; share_url?: string; embed_url?: string };

/** Unix seconds (string or number) → epoch ms, or NaN. */
export const ttTime = (v: string | number | undefined): number => (typeof v === "number" ? v * 1000 : typeof v === "string" && /^\d{9,11}$/.test(v) ? Number(v) * 1000 : NaN);

/** Ids are digit strings (64-bit). */
export const TT_ID = /^\d{1,24}$/;

/** A TikTok API client for one business account's token. */
export class TikTokApi {
  constructor(
    /** The current access token; `fresh` forces a refresh (after an auth failure). */
    private readonly token: (fresh?: boolean) => Promise<string>,
    private readonly businessId: string,
    private readonly fetchImpl: Fetch = fetch,
  ) {}

  /**
   * One tracked call with the account's token in the Access-Token header. An
   * auth failure refreshes the token once and tries again.
   */
  async call<T>(method: "GET" | "POST", path: string, params: Record<string, unknown> = {}): Promise<T> {
    const all = { business_id: this.businessId, ...params };
    const once = async (fresh: boolean) => {
      // The token first, outside the tracked call: a refresh is its own tracked call.
      const token = await this.token(fresh);
      return trackSocial("tiktok", async () => {
        if (method === "POST") return post<T>(path, all, this.fetchImpl, { "access-token": token });
        const q = new URLSearchParams();
        for (const [k, v] of Object.entries(all)) if (v !== undefined) q.set(k, typeof v === "string" ? v : JSON.stringify(v));
        const response = await this.fetchImpl(`${API}/${path}?${q}`, { method: "GET", headers: { "access-token": token, accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
        return answer<T>(response, path);
      });
    };
    try {
      return await once(false);
    } catch (e) {
      if (!(e instanceof TikTokApiError) || e.kind !== "auth") throw e;
      return once(true);
    }
  }

  // ── Reading ──

  /** The account's name (UNVERIFIED endpoint and fields: /business/get/ with username, display_name). Best effort. */
  async profile(): Promise<{ username?: string; displayName?: string }> {
    try {
      const d = await this.call<{ username?: string; display_name?: string }>("GET", "business/get/", { fields: ["username", "display_name"] });
      return { username: d.username || undefined, displayName: d.display_name || undefined };
    } catch (e) {
      if (e instanceof TikTokApiError && (e.kind === "auth" || e.kind === "transient")) throw e;
      return {};
    }
  }

  /** The account's newest videos (UNVERIFIED: the parameter and field names beyond business_id and item_id). */
  async videos(maxCount = 20, cursor?: string | number): Promise<{ videos: TtVideo[]; cursor?: string; hasMore: boolean }> {
    const d = await this.call<{ videos?: TtVideo[]; cursor?: string | number; has_more?: boolean }>("GET", "business/video/list/", {
      fields: ["item_id", "create_time", "caption", "share_url"],
      max_count: Math.min(20, maxCount),
      ...(cursor !== undefined ? { cursor } : {}),
    });
    return { videos: (d.videos ?? []).filter((v) => TT_ID.test(String(v.item_id))).map((v) => ({ ...v, item_id: String(v.item_id) })), cursor: d.cursor !== undefined ? String(d.cursor) : undefined, hasMore: !!d.has_more };
  }

  /** A page of a video's top-level comments, newest first (max 30). `commentIds` reads specific ones (≤30). */
  async comments(videoId: string, opts: { cursor?: string | number; maxCount?: number; commentIds?: string[] } = {}): Promise<{ comments: TtComment[]; cursor?: string; hasMore: boolean }> {
    const d = await this.call<{ comments?: TtComment[]; cursor?: string | number; has_more?: boolean }>("GET", "business/comment/list/", {
      video_id: videoId,
      ...(opts.commentIds?.length ? { comment_ids: opts.commentIds.slice(0, 30) } : {}),
      status: "ALL",
      sort_field: "create_time",
      sort_order: "desc",
      max_count: Math.min(30, opts.maxCount ?? 30),
      ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
    });
    return { comments: (d.comments ?? []).map(idsAsStrings), cursor: d.cursor !== undefined ? String(d.cursor) : undefined, hasMore: !!d.has_more };
  }

  /** A page of a comment's replies, newest first (max 30). TikTok can't list a hidden comment's replies. */
  async replies(videoId: string, commentId: string, cursor?: string | number): Promise<{ comments: TtComment[]; cursor?: string; hasMore: boolean }> {
    const d = await this.call<{ comments?: TtComment[]; cursor?: string | number; has_more?: boolean }>("GET", "business/comment/reply/list/", {
      video_id: videoId,
      comment_id: commentId,
      status: "ALL",
      sort_field: "create_time",
      sort_order: "desc",
      max_count: 30,
      ...(cursor !== undefined ? { cursor } : {}),
    });
    return { comments: (d.comments ?? []).map((c) => ({ ...idsAsStrings(c), parent_comment_id: c.parent_comment_id ? String(c.parent_comment_id) : commentId })), cursor: d.cursor !== undefined ? String(d.cursor) : undefined, hasMore: !!d.has_more };
  }

  // ── Writing ──

  /** Replies to a comment on one of the account's videos; returns the reply's comment id. */
  async reply(videoId: string, commentId: string, text: string): Promise<string> {
    return createdId(await this.call("POST", "business/comment/reply/create/", { video_id: videoId, comment_id: commentId, text }));
  }

  /** A new top-level comment on one of the account's videos; returns its comment id. */
  async createComment(videoId: string, text: string): Promise<string> {
    return createdId(await this.call("POST", "business/comment/create/", { video_id: videoId, text }));
  }

  /** Hides (or shows again) a comment on one of the account's videos. */
  async hide(videoId: string, commentId: string, hidden: boolean): Promise<void> {
    await this.call("POST", "business/comment/hide/", { video_id: videoId, comment_id: commentId, action: hidden ? "HIDE" : "UNHIDE" });
  }

  /** Deletes one of the account's own comments (TikTok deletes no one else's; those can only be hidden). */
  async deleteComment(commentId: string): Promise<void> {
    await this.call("POST", "business/comment/delete/", { comment_id: commentId });
  }

  async like(commentId: string, liked = true): Promise<void> {
    await this.call("POST", "business/comment/like/", { comment_id: commentId, action: liked ? "LIKE" : "UNLIKE" });
  }
}

const idsAsStrings = (c: TtComment): TtComment => ({
  ...c,
  comment_id: String(c.comment_id),
  ...(c.video_id !== undefined ? { video_id: String(c.video_id) } : {}),
  ...(c.parent_comment_id ? { parent_comment_id: String(c.parent_comment_id) } : {}),
});

/** The new comment's id from a create answer (UNVERIFIED field: comment_id, possibly nested). */
function createdId(data: unknown): string {
  const d = (data ?? {}) as { comment_id?: unknown; reply_id?: unknown; comment?: { comment_id?: unknown } };
  const id = d.comment_id ?? d.comment?.comment_id ?? d.reply_id;
  if (id === undefined || !TT_ID.test(String(id))) throw new TikTokApiError("TikTok didn't say which comment it created", "no_id", "transient", 502);
  return String(id);
}
