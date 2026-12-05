import { trackSocial } from "./argus";

/**
 * LinkedIn Community Management API and LinkedIn OAuth for the social inbox
 * (Phase 5: a company Page's comments). Every call goes through
 * trackSocial("linkedin") (Argus).
 *
 * Versioned REST API: every call sends `LinkedIn-Version` (LINKEDIN_API_VERSION,
 * default 202611, the latest on 2026-11-16; versions live at least a year) and
 * `X-Restli-Protocol-Version: 2.0.0`. URNs in paths and queries are
 * URL-encoded; Rest.li's own syntax (List(...), the parentheses of a compound
 * key) is not.
 *
 * Tokens travel only in the Authorization header (API calls) or the form body
 * (the token endpoint), never in a URL, a log line or an error. The client
 * secret only ever goes in that form body.
 */

const API = "https://api.linkedin.com/rest";
const AUTH = "https://www.linkedin.com/oauth/v2/authorization";
const TOKEN = "https://www.linkedin.com/oauth/v2/accessToken";

/** The API version pinned by default (overridden by LINKEDIN_API_VERSION, YYYYMM). */
export const LINKEDIN_DEFAULT_VERSION = "202611";

export function linkedinVersion(): string {
  const v = process.env.LINKEDIN_API_VERSION?.trim();
  return v && /^\d{6}(\.\d{2})?$/.test(v) ? v : LINKEDIN_DEFAULT_VERSION;
}

/**
 * The scopes the sign-in asks for: read and write the organization's social
 * actions (comments) and administer it (its ACLs and webhook subscriptions).
 * The docs show two pairs (`*_social` on the Posts API page, `*_social_feed`
 * on the Comments API page); which one an app gets depends on its approved
 * Community Management product (UNVERIFIED), so LINKEDIN_SCOPES can override
 * the list (space or comma separated).
 */
export const LINKEDIN_DEFAULT_SCOPES = ["r_organization_social", "w_organization_social", "rw_organization_admin"];

export function linkedinScopes(): string[] {
  const custom = process.env.LINKEDIN_SCOPES?.split(/[\s,]+/).filter((s) => /^[\w]{1,64}$/.test(s));
  return custom?.length ? custom : LINKEDIN_DEFAULT_SCOPES;
}

/** Granted scopes, from the token response (LinkedIn separates them with commas; spaces handled too). */
export const grantedScopes = (scope: string | undefined): string[] => (scope ?? "").split(/[\s,]+/).filter(Boolean);

/**
 * LinkedIn caps comments; 1,250 characters is the commonly cited limit for
 * comments (UNVERIFIED: the Comments API page doesn't state one).
 */
export const LI_COMMENT_MAX_CHARS = 1250;

export type LinkedInOAuthConfig = { clientId: string; clientSecret: string; redirectUri: string };

/** The LinkedIn app's OAuth client (LINKEDIN_CLIENT_ID / LINKEDIN_CLIENT_SECRET); null until both are set. */
export function linkedinOAuthConfig(): LinkedInOAuthConfig | null {
  const clientId = process.env.LINKEDIN_CLIENT_ID?.trim();
  const clientSecret = process.env.LINKEDIN_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return null;
  const base = (process.env.APP_URL ?? "").replace(/\/$/, "");
  return { clientId, clientSecret, redirectUri: process.env.LINKEDIN_REDIRECT_URI?.trim() || `${base}/api/v1/social/linkedin/callback` };
}

/**
 * Where webhook subscriptions point, and as which app: the developer
 * application's numeric id (LINKEDIN_APP_ID: Developer Portal > the app's
 * URL / Auth tab; not the client id) and the webhook URL registered in the
 * portal's Webhooks tab (LINKEDIN_WEBHOOK_URL, default <APP_URL>/hooks/social/linkedin).
 * Null until LINKEDIN_APP_ID is set: then comments come in by polling only.
 */
export function linkedinWebhookConfig(): { appId: string; webhookUrl: string } | null {
  const appId = process.env.LINKEDIN_APP_ID?.trim();
  if (!appId || !/^\d{1,20}$/.test(appId)) return null;
  const base = (process.env.APP_URL ?? "").replace(/\/$/, "");
  return { appId, webhookUrl: process.env.LINKEDIN_WEBHOOK_URL?.trim() || `${base}/hooks/social/linkedin` };
}

/** LinkedIn's consent screen (3-legged OAuth). */
export function linkedinAuthUrl(config: LinkedInOAuthConfig, state: string, scopes: string[] = linkedinScopes()): string {
  const u = new URL(AUTH);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", config.clientId);
  u.searchParams.set("redirect_uri", config.redirectUri);
  u.searchParams.set("state", state);
  u.searchParams.set("scope", scopes.join(" "));
  return u.toString();
}

export type LinkedInErrorKind = "auth" | "rate_limit" | "transient" | "policy" | "invalid";

export class LinkedInApiError extends Error {
  /** For Argus (failureOf reads `status`): 401 auth, 429 rate limits, LinkedIn's own status otherwise. */
  readonly status: number;
  /** For a 429: when to try again (a comment create is throttled per member for a minute). */
  readonly retryAt?: number;
  constructor(
    message: string,
    readonly httpStatus: number,
    /** LinkedIn's serviceErrorCode or code (or the OAuth error): the outbox's error code. */
    readonly code: string | undefined,
    readonly kind: LinkedInErrorKind,
    retryAt?: number,
  ) {
    super(message);
    this.name = "LinkedInApiError";
    this.status = kind === "auth" ? 401 : kind === "rate_limit" ? 429 : httpStatus;
    if (retryAt !== undefined) this.retryAt = retryAt;
  }
}

/**
 * What to do about a LinkedIn API error. 401: the grant is gone (expired,
 * revoked): reconnect. 403: not allowed (no longer an admin of the
 * organization, a scope the app lacks, a post that isn't the org's). 404:
 * gone. 429: throttled. 5xx: try again.
 */
export function classifyLinkedInError(httpStatus: number): LinkedInErrorKind {
  if (httpStatus === 401) return "auth";
  if (httpStatus === 429) return "rate_limit";
  if (httpStatus >= 500) return "transient";
  if (httpStatus === 403 || httpStatus === 404 || httpStatus === 410) return "policy";
  return "invalid";
}

type Fetch = typeof fetch;

/** What LinkedIn's token endpoint answers. */
export type LinkedInTokens = {
  access_token: string;
  /** Seconds (60 days for a fresh grant). */
  expires_in?: number;
  /** Only for apps with programmatic refresh tokens (365 days from the original grant; refreshing doesn't extend it). */
  refresh_token?: string;
  refresh_token_expires_in?: number;
  scope?: string;
};

async function tokenCall(params: Record<string, string>, fetchImpl: Fetch): Promise<LinkedInTokens> {
  return trackSocial("linkedin", async () => {
    const response = await fetchImpl(TOKEN, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(params),
      signal: AbortSignal.timeout(20_000),
    });
    const json = (await response.json().catch(() => null)) as (Partial<LinkedInTokens> & { error?: string; error_description?: string }) | null;
    if (!response.ok || !json?.access_token) {
      const code = typeof json?.error === "string" ? json.error : undefined;
      // invalid_grant, invalid_request (an expired refresh token, a code used twice): only a new sign-in fixes it.
      const kind: LinkedInErrorKind = response.status >= 500 ? "transient" : response.status === 429 ? "rate_limit" : "auth";
      throw new LinkedInApiError(`LinkedIn sign-in: ${String(json?.error_description ?? code ?? `HTTP ${response.status}`).slice(0, 200)}`, response.status, code, kind);
    }
    return json as LinkedInTokens;
  });
}

/** Trades the consent screen's code for tokens. */
export function exchangeLinkedInCode(config: LinkedInOAuthConfig, code: string, fetchImpl: Fetch = fetch): Promise<LinkedInTokens> {
  return tokenCall({ grant_type: "authorization_code", code, client_id: config.clientId, client_secret: config.clientSecret, redirect_uri: config.redirectUri }, fetchImpl);
}

/** A new access token from the refresh token (the refresh token's 365 days run from the first grant and aren't extended). */
export function refreshLinkedInToken(config: LinkedInOAuthConfig, refreshToken: string, fetchImpl: Fetch = fetch): Promise<LinkedInTokens> {
  return tokenCall({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: config.clientId, client_secret: config.clientSecret }, fetchImpl);
}

// ── URNs ──

/** A URN for a path segment or a query value: fully encoded (`urn%3Ali%3Aorganization%3A123`). */
export const encUrn = (urn: string) => encodeURIComponent(urn);

export const ORG_URN = /^urn:li:organization:\d{1,20}$/;
export const PERSON_URN = /^urn:li:person:[\w-]{1,64}$/;
/** A post a comment can be under: a share, a UGC post or an activity. */
export const POST_URN = /^urn:li:(share|ugcPost|activity):\d{1,30}$/;

/**
 * A comment URN, canonical (`urn:li:comment:(urn:li:activity:123,456)`), its
 * parent object and its comment id. Webhooks have been documented with a
 * short form (`urn:li:comment:(activity:123, 456)`); both parse to the same.
 */
export function parseCommentUrn(urn: string | undefined | null): { urn: string; parent: string; commentId: string } | null {
  const m = /^urn:li:comment:\((?:urn:li:)?(activity|share|ugcPost):(\d{1,30}),\s*(\d{1,30})\)$/.exec(urn?.trim() ?? "");
  if (!m) return null;
  const parent = `urn:li:${m[1]}:${m[2]}`;
  return { urn: `urn:li:comment:(${parent},${m[3]})`, parent, commentId: m[3]! };
}

export const postWebUrl = (postUrn: string) => `https://www.linkedin.com/feed/update/${postUrn}/`;

// ── Resources (the fields we read) ──

export type LiComment = {
  id?: string;
  commentUrn?: string;
  /** Who wrote it: a person, or an organization (our own comments as the Page). */
  actor?: string;
  /** The person behind an organization's comment. */
  agent?: string;
  /** The post it's on (share or ugcPost URN). */
  object?: string;
  message?: { text?: string };
  created?: { time?: number; actor?: string };
  lastModified?: { time?: number };
  parentComment?: string;
  commentsSummary?: { totalFirstLevelComments?: number; aggregatedTotalComments?: number };
  content?: { type?: string; url?: string; entity?: { image?: string } }[];
};

export type LiPost = { id: string; author?: string; commentary?: string; createdAt?: number; publishedAt?: number; lastModifiedAt?: number; lifecycleState?: string; visibility?: string };

export type LiAcl = { role?: string; state?: string; roleAssignee?: string; organization?: string; organizationTarget?: string };

export type LiSubscription = { expiresAt?: string | number; webhook?: string };

type LiList<T> = { elements?: T[]; paging?: { start?: number; count?: number; total?: number; links?: unknown[] } };

/** A LinkedIn API client for one member's token. */
export class LinkedInApi {
  constructor(
    /** The current access token; `fresh` forces a refresh (after a 401). */
    private readonly token: (fresh?: boolean) => Promise<string>,
    private readonly fetchImpl: Fetch = fetch,
  ) {}

  /**
   * One tracked call. `path` is relative to /rest and already encoded; so is
   * `query` (Rest.li syntax must not be encoded twice). A 401 refreshes the
   * token (when there is a refresh token) and tries once more.
   */
  async call<T>(method: "GET" | "POST" | "PUT" | "DELETE", path: string, opts: { query?: string; body?: unknown; restliMethod?: string; allowNotFound?: boolean } = {}): Promise<{ json: T; headers: Headers; status: number }> {
    const url = `${API}/${path}${opts.query ? `?${opts.query}` : ""}`;
    const once = async (fresh: boolean) => {
      // The token first, outside the tracked call: a refresh is its own tracked call (tokenCall).
      const token = await this.token(fresh);
      return trackSocial("linkedin", async () => {
        const response = await this.fetchImpl(url, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            "linkedin-version": linkedinVersion(),
            "x-restli-protocol-version": "2.0.0",
            accept: "application/json",
            ...(opts.restliMethod ? { "x-restli-method": opts.restliMethod } : {}),
            ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
          },
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
          signal: AbortSignal.timeout(20_000),
        });
        const text = response.status === 204 ? "" : await response.text().catch(() => "");
        let json: any = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }
        // An expected "there is none" (a subscription lookup) is an answer, not a failure (nor one in Argus).
        if (response.status === 404 && opts.allowNotFound) return { json: null as T, headers: response.headers, status: 404 };
        if (!response.ok) {
          const kind = classifyLinkedInError(response.status);
          const code = json?.serviceErrorCode !== undefined ? String(json.serviceErrorCode) : (json?.code ?? undefined);
          // Comment creation is throttled per member for a minute; other 429s are daily app/member limits (unpublished).
          const after = Number(response.headers.get("retry-after"));
          const retryAt = kind === "rate_limit" ? Date.now() + (Number.isFinite(after) && after > 0 ? after * 1000 : 60_000) : undefined;
          throw new LinkedInApiError(`LinkedIn ${method} ${path.split(/[/?]/)[0]}: ${String(json?.message ?? `HTTP ${response.status}`).slice(0, 200)}`, response.status, code, kind, retryAt);
        }
        return { json: json as T, headers: response.headers, status: response.status };
      });
    };
    try {
      return await once(false);
    } catch (e) {
      if (!(e instanceof LinkedInApiError) || e.httpStatus !== 401) throw e;
      return once(true);
    }
  }

  // ── Connecting ──

  /** The organizations the member administers (approved ADMINISTRATOR role), and who the member is. */
  async adminOrganizations(): Promise<{ orgUrn: string; personUrn: string | null }[]> {
    const { json } = await this.call<LiList<LiAcl>>("GET", "organizationAcls", { query: "q=roleAssignee&role=ADMINISTRATOR&state=APPROVED&count=100&start=0" });
    const out = new Map<string, string | null>();
    for (const acl of json?.elements ?? []) {
      // The docs' sample names the org `organizationTarget` in one place and `organization` in another.
      const org = acl.organizationTarget ?? acl.organization;
      if (!org || !ORG_URN.test(org) || (acl.state && acl.state !== "APPROVED") || (acl.role && acl.role !== "ADMINISTRATOR")) continue;
      out.set(org, acl.roleAssignee && PERSON_URN.test(acl.roleAssignee) ? acl.roleAssignee : null);
    }
    return [...out].map(([orgUrn, personUrn]) => ({ orgUrn, personUrn }));
  }

  /** An organization's name (best effort: its URN when it can't be read). */
  async organizationName(orgUrn: string): Promise<string> {
    const id = orgUrn.split(":").pop()!;
    try {
      const { json } = await this.call<{ localizedName?: string; vanityName?: string }>("GET", `organizations/${encodeURIComponent(id)}`);
      return json?.localizedName || json?.vanityName || orgUrn;
    } catch (e) {
      if (e instanceof LinkedInApiError && e.kind === "auth") throw e;
      return orgUrn;
    }
  }

  // ── Reading ──

  /** The organization's most recent posts (newest first by creation). */
  async orgPosts(orgUrn: string, count: number, start = 0): Promise<LiPost[]> {
    const { json } = await this.call<LiList<LiPost>>("GET", "posts", {
      query: `q=author&author=${encUrn(orgUrn)}&count=${Math.min(100, count)}&start=${start}&sortBy=CREATED`,
      restliMethod: "FINDER",
    });
    return json?.elements ?? [];
  }

  /** One post (its text for the thread's excerpt). */
  async post(postUrn: string): Promise<LiPost> {
    const { json } = await this.call<LiPost>("GET", `posts/${encUrn(postUrn)}`);
    return json;
  }

  /** A page of comments on a post, or of replies under a comment (a comment URN as the target). */
  async comments(targetUrn: string, start = 0, count = 100): Promise<{ elements: LiComment[]; more: boolean }> {
    const { json } = await this.call<LiList<LiComment>>("GET", `socialActions/${encUrn(targetUrn)}/comments`, { query: `start=${start}&count=${count}` });
    const elements = json?.elements ?? [];
    const total = json?.paging?.total;
    return { elements, more: typeof total === "number" ? start + elements.length < total : elements.length >= count };
  }

  /**
   * One comment, from its URN. The comment is read under its parent object
   * (the activity in its URN); UNVERIFIED that socialActions takes an
   * activity URN for a single-comment read (the docs list share, ugcPost and
   * comment URNs), so `postUrn` (the share/ugcPost, when known) is tried first.
   */
  async comment(commentUrn: string, postUrn?: string): Promise<LiComment> {
    const parsed = parseCommentUrn(commentUrn);
    if (!parsed) throw new LinkedInApiError("Not a LinkedIn comment URN", 400, "bad_urn", "invalid");
    const targets = [...new Set([postUrn, parsed.parent].filter((t): t is string => !!t && POST_URN.test(t)))];
    let last: unknown;
    for (const target of targets) {
      try {
        const { json } = await this.call<LiComment>("GET", `socialActions/${encUrn(target)}/comments/${encodeURIComponent(parsed.commentId)}`);
        return json;
      } catch (e) {
        last = e;
        if (!(e instanceof LinkedInApiError) || (e.httpStatus !== 404 && e.httpStatus !== 400)) throw e;
      }
    }
    throw last;
  }

  // ── Writing ──

  /**
   * A comment as the organization: on a post (`parentComment` unset) or
   * nested under a comment (the parent comment's URN is the path target).
   * Returns the new comment's URN (from the body's commentUrn, or built from
   * the x-restli-id header).
   */
  async createComment(orgUrn: string, postUrn: string, text: string, parentComment?: string): Promise<string> {
    const target = parentComment ?? postUrn;
    const body = { actor: orgUrn, object: postUrn, message: { text }, ...(parentComment ? { parentComment } : {}) };
    const { json, headers } = await this.call<LiComment>("POST", `socialActions/${encUrn(target)}/comments`, { body });
    const id = json?.id ?? headers.get("x-restli-id") ?? undefined;
    const urn = parseCommentUrn(json?.commentUrn)?.urn;
    if (urn) return urn;
    // Comment URNs are keyed by the activity, which a share/ugcPost URN isn't; without commentUrn in the body fall back to the post's URN.
    const parent = parseCommentUrn(parentComment)?.parent ?? postUrn;
    if (!id) throw new LinkedInApiError("LinkedIn didn't say which comment it created", 502, "no_id", "transient");
    return `urn:li:comment:(${parent},${id})`;
  }

  /** Deletes one of the organization's comments. */
  async deleteComment(orgUrn: string, postUrn: string, commentId: string): Promise<void> {
    await this.call("DELETE", `socialActions/${encUrn(postUrn)}/comments/${encodeURIComponent(commentId)}`, { query: `actor=${encUrn(orgUrn)}` });
  }

  // ── Webhook subscriptions (ORGANIZATION_SOCIAL_ACTION_NOTIFICATIONS) ──

  /** The subscription's compound key: values encoded, the key's own syntax not. */
  static subscriptionKey(appId: string, personUrn: string, orgUrn: string): string {
    return `(developerApplication:${encUrn(`urn:li:developerApplication:${appId}`)},user:${encUrn(personUrn)},entity:${encUrn(orgUrn)},eventType:ORGANIZATION_SOCIAL_ACTION_NOTIFICATIONS)`;
  }

  /** Subscribes (or re-subscribes) the member for the organization's social actions. */
  async subscribe(appId: string, personUrn: string, orgUrn: string, webhookUrl: string): Promise<void> {
    await this.call("PUT", `eventSubscriptions/${LinkedInApi.subscriptionKey(appId, personUrn, orgUrn)}`, { body: { webhook: webhookUrl } });
  }

  /** The member's subscription for the organization, or null when there is none. */
  async subscription(appId: string, personUrn: string, orgUrn: string): Promise<LiSubscription | null> {
    const { json, status } = await this.call<LiSubscription>("GET", `eventSubscriptions/${LinkedInApi.subscriptionKey(appId, personUrn, orgUrn)}`, { allowNotFound: true });
    return status === 404 ? null : (json ?? {});
  }

  async unsubscribe(appId: string, personUrn: string, orgUrn: string): Promise<void> {
    await this.call("DELETE", `eventSubscriptions/${LinkedInApi.subscriptionKey(appId, personUrn, orgUrn)}`, { allowNotFound: true });
  }
}
