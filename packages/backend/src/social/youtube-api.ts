import { trackSocial } from "./argus";
import { QUOTA_COST, type QuotaMethod } from "./youtube-quota";

/**
 * YouTube Data API v3 and Google OAuth for the social inbox (Phase 4).
 * Every call goes through trackSocial("youtube") (Argus).
 *
 * Tokens travel only in the Authorization header (API calls) or the form
 * body (the token endpoint), never in a URL that could be logged, and never
 * in errors. Raw fetch rather than googleapis: the same shape as meta-api.ts,
 * so tests fake one fetch and every call is tracked and metered the same way.
 *
 * Its own Google OAuth client (YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET),
 * like Google Calendar's (connector.store.ts GCAL_*): youtube.force-ssl is a
 * sensitive scope with its own verification, and the plan gives YouTube its
 * own Google Cloud project so its 10,000 units a day aren't shared.
 */

const API = "https://www.googleapis.com/youtube/v3";
const AUTH = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN = "https://oauth2.googleapis.com/token";
const REVOKE = "https://oauth2.googleapis.com/revoke";

/** Needed for every comment write, and to read held comments. */
export const YOUTUBE_SCOPE = "https://www.googleapis.com/auth/youtube.force-ssl";

/** YouTube's comment length limit (comments.insert / commentThreads.insert). */
export const YT_COMMENT_MAX_CHARS = 10_000;

export type YouTubeOAuthConfig = { clientId: string; clientSecret: string; redirectUri: string };

/** The Google OAuth client for YouTube, from YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET; null until both are set. */
export function youtubeOAuthConfig(): YouTubeOAuthConfig | null {
  const clientId = process.env.YOUTUBE_CLIENT_ID?.trim();
  const clientSecret = process.env.YOUTUBE_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return null;
  const base = (process.env.APP_URL ?? "").replace(/\/$/, "");
  // Like GMAIL_REDIRECT_URI / GCAL_REDIRECT_URI: an override for a site whose API lives elsewhere.
  return { clientId, clientSecret, redirectUri: process.env.YOUTUBE_REDIRECT_URI?.trim() || `${base}/api/v1/social/youtube/callback` };
}

/** Google's consent screen: offline access (a refresh token), always asking (so the refresh token is always sent). */
export function youtubeAuthUrl(config: YouTubeOAuthConfig, state: string): string {
  const u = new URL(AUTH);
  u.searchParams.set("client_id", config.clientId);
  u.searchParams.set("redirect_uri", config.redirectUri);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("scope", YOUTUBE_SCOPE);
  u.searchParams.set("access_type", "offline");
  u.searchParams.set("prompt", "consent");
  u.searchParams.set("include_granted_scopes", "true");
  u.searchParams.set("state", state);
  return u.toString();
}

/** How a failed Google call should be handled (the same kinds as Meta's; see platform.ts outcomeOf). */
export type GoogleErrorKind = "auth" | "rate_limit" | "transient" | "policy" | "invalid";

export class GoogleApiError extends Error {
  /** For Argus (failureOf reads `status`): 401 auth, 429 rate limits, Google's own status otherwise. */
  readonly status: number;
  constructor(
    message: string,
    readonly httpStatus: number,
    /** Google's error reason (quotaExceeded, commentNotFound, invalid_grant...): the outbox's error code. */
    readonly code: string | undefined,
    readonly kind: GoogleErrorKind,
  ) {
    super(message);
    this.name = "GoogleApiError";
    this.status = kind === "auth" ? 401 : kind === "rate_limit" ? 429 : httpStatus;
  }
  /** Google's daily quota is spent (not a short rate limit). */
  get quotaExceeded(): boolean {
    return this.code === "quotaExceeded" || this.code === "dailyLimitExceeded";
  }
}

const RATE_LIMIT_REASONS = new Set(["quotaExceeded", "dailyLimitExceeded", "rateLimitExceeded", "userRateLimitExceeded"]);
/** The token lacks the scope (the person unticked it, or an old grant): only a reconnect fixes it. */
const AUTH_REASONS = new Set(["authError", "insufficientPermissions", "ACCESS_TOKEN_SCOPE_INSUFFICIENT"]);

/** What to do about a YouTube Data API error, from its status and first reason. */
export function classifyGoogleError(httpStatus: number, reason?: string): GoogleErrorKind {
  if (httpStatus === 401) return "auth";
  if (reason && AUTH_REASONS.has(reason)) return "auth";
  if (httpStatus === 429 || (reason && RATE_LIMIT_REASONS.has(reason))) return "rate_limit";
  if (httpStatus >= 500) return "transient";
  // Not allowed (comments off, not the channel's video, a banned commenter), or gone (commentNotFound, videoNotFound).
  if (httpStatus === 403 || httpStatus === 404) return "policy";
  return "invalid";
}

type Fetch = typeof fetch;

/** What the token endpoint answers. */
export type GoogleTokens = { access_token: string; expires_in?: number; refresh_token?: string; scope?: string; token_type?: string };

/** POSTs to Google's token endpoint. Any 4xx (invalid_grant: revoked, expired, a Testing project's 7 days) means reconnect. */
async function tokenCall(params: Record<string, string>, fetchImpl: Fetch): Promise<GoogleTokens> {
  return trackSocial("youtube", async () => {
    const response = await fetchImpl(TOKEN, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params),
      signal: AbortSignal.timeout(20_000),
    });
    const json = (await response.json().catch(() => null)) as (Partial<GoogleTokens> & { error?: string; error_description?: string }) | null;
    if (!response.ok || !json?.access_token) {
      const reason = typeof json?.error === "string" ? json.error : undefined;
      const kind: GoogleErrorKind = response.status >= 500 ? "transient" : response.status === 429 ? "rate_limit" : "auth";
      throw new GoogleApiError(`Google sign-in: ${(json?.error_description ?? reason ?? `HTTP ${response.status}`).slice(0, 200)}`, response.status, reason, kind);
    }
    return json as GoogleTokens;
  });
}

/** Trades the consent screen's code for tokens (an access token and, with access_type=offline, a refresh token). */
export function exchangeGoogleCode(config: YouTubeOAuthConfig, code: string, fetchImpl: Fetch = fetch): Promise<GoogleTokens> {
  return tokenCall({ grant_type: "authorization_code", code, client_id: config.clientId, client_secret: config.clientSecret, redirect_uri: config.redirectUri }, fetchImpl);
}

/** A new access token from the refresh token (Google doesn't rotate refresh tokens; keep the old one if none comes back). */
export function refreshGoogleToken(config: YouTubeOAuthConfig, refreshToken: string, fetchImpl: Fetch = fetch): Promise<GoogleTokens> {
  return tokenCall({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: config.clientId, client_secret: config.clientSecret }, fetchImpl);
}

/** Revokes a token (on disconnect). The token goes in the form body, not the URL. */
export async function revokeGoogleToken(token: string, fetchImpl: Fetch = fetch): Promise<void> {
  await trackSocial("youtube", async () => {
    const response = await fetchImpl(REVOKE, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }),
      signal: AbortSignal.timeout(20_000),
    });
    // 400 invalid_token: already revoked or expired, which is what we wanted.
    if (!response.ok && response.status !== 400) throw new GoogleApiError(`Google revoke: HTTP ${response.status}`, response.status, undefined, response.status >= 500 ? "transient" : "invalid");
  });
}

// ── Resources (the fields we read) ──

export type YtCommentSnippet = {
  channelId?: string;
  videoId?: string;
  parentId?: string;
  authorDisplayName?: string;
  authorChannelId?: { value?: string };
  authorChannelUrl?: string;
  textDisplay?: string;
  textOriginal?: string;
  likeCount?: number;
  publishedAt?: string;
  updatedAt?: string;
  moderationStatus?: string;
};
export type YtComment = { id: string; snippet?: YtCommentSnippet };
export type YtCommentThread = {
  id: string;
  snippet?: { channelId?: string; videoId?: string; canReply?: boolean; totalReplyCount?: number; isPublic?: boolean; topLevelComment?: YtComment };
  replies?: { comments?: YtComment[] };
};
export type YtChannel = { id: string; snippet?: { title?: string; customUrl?: string } };
export type YtVideo = { id: string; snippet?: { title?: string; channelId?: string } };
type YtList<T> = { items?: T[]; nextPageToken?: string };

/**
 * The quota hook: called before each call with its method and units; throws
 * (a QuotaRefusedError) to refuse it. `exhausted` is told when Google itself
 * answers quotaExceeded.
 */
export type QuotaHook = {
  charge(method: QuotaMethod, units: number, write: boolean): Promise<void>;
  exhausted(): Promise<void>;
};

/** A YouTube Data API client for one account: its token, its quota meter. */
export class YouTubeApi {
  constructor(
    /** The current access token; `fresh` forces a refresh (after a 401). */
    private readonly token: (fresh?: boolean) => Promise<string>,
    private readonly quota: QuotaHook,
    private readonly fetchImpl: Fetch = fetch,
  ) {}

  /** One metered, tracked call. A 401 refreshes the token and tries once more (Google ends access tokens early sometimes). */
  async call<T>(quotaMethod: QuotaMethod, method: "GET" | "POST" | "DELETE", path: string, params: Record<string, string | number | undefined>, body?: unknown): Promise<T> {
    const write = method !== "GET";
    await this.quota.charge(quotaMethod, QUOTA_COST[quotaMethod], write);
    const u = new URL(`${API}/${path}`);
    for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, String(v));
    const once = async (fresh: boolean) => {
      // The token first, outside the tracked call: a refresh is its own tracked call (tokenCall).
      const token = await this.token(fresh);
      return trackSocial("youtube", async () => {
        const response = await this.fetchImpl(u.toString(), {
          method,
          headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(20_000),
        });
        // setModerationStatus and delete answer 204 with no body.
        const text = response.status === 204 ? "" : await response.text().catch(() => "");
        let json: any = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }
        if (!response.ok) {
          const reason: string | undefined = json?.error?.errors?.[0]?.reason ?? json?.error?.status;
          const kind = classifyGoogleError(response.status, reason);
          throw new GoogleApiError(`YouTube ${quotaMethod}: ${String(json?.error?.message ?? `HTTP ${response.status}`).slice(0, 200)}`, response.status, reason, kind);
        }
        return json as T;
      });
    };
    try {
      return await once(false);
    } catch (e) {
      if (e instanceof GoogleApiError && e.quotaExceeded) await this.quota.exhausted();
      if (!(e instanceof GoogleApiError) || e.httpStatus !== 401) throw e;
      return once(true);
    }
  }

  // ── Connecting ──

  /** The channel(s) the signed-in Google account (or the brand account it picked) owns. */
  async myChannels(): Promise<YtChannel[]> {
    const res = await this.call<YtList<YtChannel>>("channels.list", "GET", "channels", { part: "snippet", mine: "true", maxResults: 50 });
    return res?.items ?? [];
  }

  // ── Reading ──

  /** One page of the channel's comment threads, newest first, with a few replies each. */
  commentThreads(channelId: string, pageToken?: string): Promise<YtList<YtCommentThread>> {
    return this.call("commentThreads.list", "GET", "commentThreads", {
      part: "snippet,replies",
      allThreadsRelatedToChannelId: channelId,
      order: "time",
      maxResults: 100,
      textFormat: "plainText",
      pageToken,
    });
  }

  /** One page of a thread's replies (commentThreads only carries a subset). */
  replies(parentId: string, pageToken?: string): Promise<YtList<YtComment>> {
    return this.call("comments.list", "GET", "comments", { part: "snippet", parentId, maxResults: 100, textFormat: "plainText", pageToken });
  }

  /** Titles for up to 50 videos (one unit). */
  async videos(ids: string[]): Promise<YtVideo[]> {
    if (!ids.length) return [];
    const res = await this.call<YtList<YtVideo>>("videos.list", "GET", "videos", { part: "snippet", id: ids.slice(0, 50).join(","), maxResults: 50 });
    return res?.items ?? [];
  }

  // ── Writing ──

  /** A reply under a top-level comment (comments.insert). Returns the new comment's id. */
  async reply(parentId: string, text: string): Promise<string> {
    const res = await this.call<YtComment>("comments.insert", "POST", "comments", { part: "snippet" }, { snippet: { parentId, textOriginal: text } });
    return res.id;
  }

  /** A new top-level comment on one of the channel's videos (commentThreads.insert). Returns the thread's (= its comment's) id. */
  async comment(videoId: string, text: string): Promise<string> {
    // snippet.channelId isn't in the current doc (older versions required it); left out (UNVERIFIED live).
    const res = await this.call<YtCommentThread>("commentThreads.insert", "POST", "commentThreads", { part: "snippet" }, { snippet: { videoId, topLevelComment: { snippet: { textOriginal: text } } } });
    return res.snippet?.topLevelComment?.id ?? res.id;
  }

  /** Holds a comment for review, publishes it again, or rejects (removes) it. Up to 50 ids; empty body, 204. */
  async setModerationStatus(ids: string[], status: "heldForReview" | "published" | "rejected"): Promise<void> {
    await this.call("comments.setModerationStatus", "POST", "comments/setModerationStatus", { id: ids.slice(0, 50).join(","), moderationStatus: status });
  }

  /** Deletes one of the channel's own comments (others' comments can only be rejected). */
  async deleteComment(id: string): Promise<void> {
    await this.call("comments.delete", "DELETE", "comments", { id });
  }
}
