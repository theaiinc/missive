import { trackSocial, type SocialTarget } from "./argus";

/**
 * Meta Graph API: Facebook Pages (comments) and, from Phase 2, Messenger and
 * Instagram. Every call goes through trackSocial (Argus).
 *
 * Tokens travel only in the Authorization header or the form body of the
 * token exchange, never in a URL that could be logged, and never in errors.
 */

/** The Graph API version calls are pinned to (META_GRAPH_VERSION overrides it). */
export const DEFAULT_GRAPH_VERSION = "v27.0";
export const graphVersion = () => process.env.META_GRAPH_VERSION?.match(/^v\d+\.\d+$/)?.[0] ?? DEFAULT_GRAPH_VERSION;
const GRAPH = "https://graph.facebook.com";

/** Facebook Login scopes for connecting a Page's comments (Phase 1). */
export const PAGE_COMMENT_SCOPES = ["pages_show_list", "pages_read_engagement", "pages_manage_engagement", "pages_manage_metadata", "pages_read_user_content"];
/** Messenger (Phase 2): the Page's DMs and private replies to comments. Depends on pages_manage_metadata and pages_show_list. */
export const MESSENGER_SCOPES = ["pages_messaging"];
/**
 * Instagram (Phase 3): the professional account linked to a Page, through the
 * Instagram API with Facebook Login (not the newer "Instagram API with
 * Instagram Login"). Same Meta app, same Facebook Login, same Page token: the
 * plan keeps one login and one token per Page, and Facebook Login is the only
 * flavour that reaches an IG account through its Page (and the Page's Send
 * API for IG DMs). Every call goes to graph.facebook.com with the Page token.
 * Dependencies: pages_show_list, pages_read_engagement, pages_manage_metadata
 * (already in PAGE_COMMENT_SCOPES), and pages_messaging for private replies.
 */
export const INSTAGRAM_SCOPES = ["instagram_basic", "instagram_manage_comments", "instagram_manage_messages"];
/** What one Facebook Login asks for without Instagram: a Page joins the inbox for comments and Messenger at once. */
export const META_LOGIN_SCOPES = [...PAGE_COMMENT_SCOPES, ...MESSENGER_SCOPES];

/**
 * Whether Facebook Login also asks for Instagram (META_INSTAGRAM=1). Off by
 * default on purpose: until the Meta app has the Instagram use case and its
 * permissions, Facebook's dialog refuses the whole login over the unknown
 * scopes ("Invalid Scopes"), which would break connecting Pages at all.
 */
export const instagramEnabled = () => /^(1|true|on|yes)$/i.test(process.env.META_INSTAGRAM?.trim() ?? "");

/** The scopes one Facebook Login asks for now: Pages and Messenger, plus Instagram when it's on. */
export const metaLoginScopes = () => (instagramEnabled() ? [...META_LOGIN_SCOPES, ...INSTAGRAM_SCOPES] : META_LOGIN_SCOPES);

/** Page webhook fields for comments. */
export const FEED_WEBHOOK_FIELDS = ["feed"];
/**
 * Page webhook fields for Messenger. message_deliveries is left out on purpose:
 * one event per message sent, and the inbox shows reads, not deliveries.
 */
export const MESSENGER_WEBHOOK_FIELDS = ["messages", "messaging_postbacks", "message_echoes", "message_reads"];
/**
 * The `instagram` object's webhook fields. These are set once in the App
 * Dashboard (Webhooks → Instagram), not per account: there is no API to
 * subscribe an IG account's fields under Facebook Login. Echoes come inside
 * `messages` (is_echo), there is no message_echoes field for Instagram.
 * `mentions` (@mentions in others' posts) is left for later: the plan covers
 * comments on our own media and DMs.
 */
export const INSTAGRAM_WEBHOOK_FIELDS = ["comments", "messages"];
/**
 * What the linked Page itself must be subscribed with for its IG account's
 * webhooks to flow: Meta's IG webhooks setup (Facebook Login) says to also
 * subscribe the Page (POST /{page-id}/subscribed_apps); its example uses
 * `feed`, which only serves to install the app on the Page. (UNVERIFIED live:
 * whether any Page field will do, or whether `feed` is required.)
 */
export const INSTAGRAM_PAGE_FIELDS = ["feed"];

/** How a failed Graph call should be handled (see classifyMetaError). */
export type MetaErrorKind =
  /** The token is no longer accepted (190, 102, 463, 467): reconnect. */
  | "auth"
  /** App, Page or user rate limit (4, 17, 32, 613, 80001…): back off and retry. */
  | "rate_limit"
  /** Meta's side (5xx, 1, 2): retry. */
  | "transient"
  /** A rule says no (window closed, object deleted, no permission): never retried. */
  | "policy"
  /** Anything else: the request itself is wrong; not retried. */
  | "invalid";

export class MetaApiError extends Error {
  /** For Argus (failureOf reads `status`): 401 auth, 429 rate limits, Meta's own status otherwise. */
  readonly status: number;
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly code: number | undefined,
    readonly subcode: number | undefined,
    readonly kind: MetaErrorKind,
  ) {
    super(message);
    this.name = "MetaApiError";
    this.status = kind === "auth" ? 401 : kind === "rate_limit" ? 429 : httpStatus;
  }
}

const RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80001, 80002, 80004, 80005, 80006, 80008]);
const AUTH_CODES = new Set([102, 190, 463, 467]);
/** Subcodes on 190/10/200 etc. that mean the person must sign in again. */
const AUTH_SUBCODES = new Set([458, 459, 460, 463, 464, 467, 492]);
/**
 * Rules rather than faults: outside the messaging window (10 with 2018278,
 * 551 person unavailable, 2018108/2018109 can't message), a deleted or hidden
 * object (100 with 33, 1705…), private reply already sent (10900), comments off
 * on the post (368 with 1404102…), no permission for this object (10, 200…299).
 */
const POLICY_CODES = new Set([10, 200, 230, 368, 551, 10900, 2018001, 2018108, 2018109, 2018278, 1545041, 2534022]);
// Messenger: 2534022 outside the window, 2534025 private reply not allowed (already sent, or the comment is too old),
// 1545041 person unavailable, 2018028 can't message non-testers before App Review.
const POLICY_SUBCODES = new Set([33, 1705, 2018278, 2018001, 2018108, 2018028, 1446036, 1404078, 1404102, 1545041, 2534022, 2534025]);

/** What to do about a Graph error, from Meta's error code and subcode. */
export function classifyMetaError(httpStatus: number, code?: number, subcode?: number): MetaErrorKind {
  if (code !== undefined && AUTH_CODES.has(code)) return "auth";
  if (subcode !== undefined && AUTH_SUBCODES.has(subcode)) return "auth";
  if (code !== undefined && RATE_LIMIT_CODES.has(code)) return "rate_limit";
  if (httpStatus === 429) return "rate_limit";
  if (subcode !== undefined && POLICY_SUBCODES.has(subcode)) return "policy";
  if (code !== undefined && (POLICY_CODES.has(code) || (code >= 200 && code < 300))) return "policy";
  if (code === 1 || code === 2 || httpStatus >= 500) return "transient";
  return "invalid";
}

type Fetch = typeof fetch;

export type GraphFrom = { id: string; name?: string };
export type GraphComment = {
  id: string;
  message?: string;
  created_time?: string;
  from?: GraphFrom;
  parent?: { id: string };
  permalink_url?: string;
  is_hidden?: boolean;
  can_reply_privately?: boolean;
  attachment?: { type?: string; media?: { image?: { src?: string } }; url?: string; target?: { id?: string } };
  comments?: { data: GraphComment[] };
};
/** A Messenger message as the Conversations API returns it (fields named in MESSAGE_FIELDS). */
export type GraphMessage = {
  id: string;
  created_time?: string;
  message?: string;
  /** Instagram conversations name people by `username` (Messenger by `name`). */
  from?: { id: string; name?: string; username?: string };
  to?: { data?: { id: string; name?: string; username?: string }[] };
  // The attachments edge's shape (image_data.url, file_url, video_data.url) is from memory, UNVERIFIED in the Phase 0 research.
  attachments?: { data?: { mime_type?: string; name?: string; file_url?: string; image_data?: { url?: string }; video_data?: { url?: string } }[] };
};
export type GraphConversation = { id: string; updated_time?: string; participants?: { data?: { id: string; name?: string; username?: string }[] }; messages?: { data?: GraphMessage[] } };

/** An Instagram media item (IG Media fields; the /media edge's field list is partly UNVERIFIED, see the reference). */
export type IgMedia = { id: string; caption?: string; permalink?: string; timestamp?: string; media_product_type?: string; comments_count?: number };
/** An Instagram comment (IG Comment fields). */
export type IgComment = {
  id: string;
  text?: string;
  timestamp?: string;
  username?: string;
  from?: { id: string; username?: string };
  hidden?: boolean;
  parent_id?: string;
  media?: { id: string };
  replies?: { data?: IgComment[] };
};
/** The IG professional account linked to a Page (instagram_business_account). */
export type LinkedInstagram = { id: string; username?: string; name?: string };

/** One Send API request body (POST /{page-id}/messages). */
export type SendMessageBody = {
  recipient: { id: string } | { comment_id: string };
  messaging_type?: "RESPONSE" | "UPDATE" | "MESSAGE_TAG";
  tag?: "HUMAN_AGENT";
  message: { text: string; metadata?: string } | { attachment: { type: "image"; payload: { url: string; is_reusable?: boolean } }; metadata?: string };
};
export type SendMessageResult = { recipient_id?: string; message_id: string };

export type GraphPost = { id: string; message?: string; permalink_url?: string; created_time?: string; updated_time?: string };
export type ManagedPage = { id: string; name: string; accessToken: string; tasks: string[] };

const COMMENT_FIELDS = "id,message,created_time,from{id,name},parent{id},permalink_url,is_hidden,can_reply_privately,attachment";

/** A Graph API client for one access token (a Page token, or a person's user token while connecting). */
export class MetaApi {
  constructor(
    private readonly accessToken: string,
    private readonly target: SocialTarget = "facebook",
    private readonly fetchImpl: Fetch = fetch,
  ) {}

  private url(path: string, params?: Record<string, string | number | undefined>) {
    const u = new URL(`${GRAPH}/${graphVersion()}/${path.replace(/^\//, "")}`);
    for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined) u.searchParams.set(k, String(v));
    return u.toString();
  }

  /** One Graph call; Meta's error body becomes a MetaApiError (message and codes, never the token). */
  async call<T>(method: "GET" | "POST" | "DELETE", path: string, params?: Record<string, string | number | undefined>, body?: Record<string, unknown>): Promise<T> {
    return trackSocial(this.target, async () => {
      const response = await this.fetchImpl(this.url(path, params), {
        method,
        headers: {
          authorization: `Bearer ${this.accessToken}`,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20_000),
      });
      const json = (await response.json().catch(() => null)) as (T & { error?: { message?: string; code?: number; error_subcode?: number } }) | null;
      if (!response.ok || json?.error) {
        const e = json?.error;
        const kind = classifyMetaError(response.status, e?.code, e?.error_subcode);
        throw new MetaApiError(
          `Graph ${method} ${path.split("?")[0]!.replace(/\d{5,}/g, ":id")}: ${(e?.message ?? `HTTP ${response.status}`).slice(0, 200)}`,
          response.status,
          e?.code,
          e?.error_subcode,
          kind,
        );
      }
      return json as T;
    });
  }

  // ── Connecting ──

  /** The Pages the signed-in person can act for, with each Page's token (from a long-lived user token they don't expire). */
  async managedPages(): Promise<ManagedPage[]> {
    const pages: ManagedPage[] = [];
    let after: string | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await this.call<{ data: { id: string; name: string; access_token: string; tasks?: string[] }[]; paging?: { cursors?: { after?: string }; next?: string } }>(
        "GET",
        "me/accounts",
        { fields: "id,name,access_token,tasks", limit: 100, after },
      );
      for (const p of page.data ?? []) pages.push({ id: p.id, name: p.name, accessToken: p.access_token, tasks: p.tasks ?? [] });
      after = page.paging?.next ? page.paging.cursors?.after : undefined;
      if (!after) break;
    }
    return pages;
  }

  /** Subscribes our app to the Page's webhooks (this client holds the Page token). */
  subscribeApp(pageId: string, fields: string[]): Promise<{ success: boolean }> {
    return this.call("POST", `${pageId}/subscribed_apps`, { subscribed_fields: fields.join(",") });
  }

  unsubscribeApp(pageId: string): Promise<{ success: boolean }> {
    return this.call("DELETE", `${pageId}/subscribed_apps`);
  }

  // ── Reading ──

  /**
   * The Page's newest posts (newest first), where reconciliation looks for new
   * comments. `since` (seconds) filters on when a post was published, so it's
   * only for the backfill; reconciliation reads the latest posts' comments since its cursor.
   */
  async recentPosts(pageId: string, since?: number, limit = 25): Promise<GraphPost[]> {
    const res = await this.call<{ data: GraphPost[] }>("GET", `${pageId}/published_posts`, {
      fields: "id,message,permalink_url,created_time,updated_time",
      since,
      limit,
    });
    return res.data ?? [];
  }

  async post(postId: string): Promise<GraphPost> {
    return this.call<GraphPost>("GET", postId, { fields: "id,message,permalink_url,created_time" });
  }

  /** Every comment on a post (top-level and replies, filter=stream), oldest first, newer than `since` (seconds) when given. */
  async postComments(postId: string, since?: number, max = 500): Promise<GraphComment[]> {
    const out: GraphComment[] = [];
    let after: string | undefined;
    while (out.length < max) {
      const res = await this.call<{ data: GraphComment[]; paging?: { cursors?: { after?: string }; next?: string } }>("GET", `${postId}/comments`, {
        fields: COMMENT_FIELDS,
        filter: "stream",
        order: "chronological",
        limit: 100,
        since,
        after,
      });
      out.push(...(res.data ?? []));
      after = res.paging?.next ? res.paging.cursors?.after : undefined;
      if (!after) break;
    }
    return out;
  }

  comment(commentId: string): Promise<GraphComment> {
    return this.call<GraphComment>("GET", commentId, { fields: COMMENT_FIELDS });
  }

  // ── Acting (as the Page) ──

  /** Replies to a comment, or comments on a post (same endpoint): returns the new comment's id. */
  async addComment(objectId: string, message: string, attachmentUrl?: string): Promise<string> {
    const res = await this.call<{ id: string }>("POST", `${objectId}/comments`, undefined, {
      message,
      ...(attachmentUrl ? { attachment_url: attachmentUrl } : {}),
    });
    return res.id;
  }

  setHidden(commentId: string, hidden: boolean): Promise<{ success: boolean }> {
    return this.call("POST", commentId, undefined, { is_hidden: hidden });
  }

  remove(objectId: string): Promise<{ success: boolean }> {
    return this.call("DELETE", objectId);
  }

  like(objectId: string): Promise<{ success: boolean }> {
    return this.call("POST", `${objectId}/likes`);
  }

  // ── Messenger (as the Page; this client is created with target "messenger") ──

  /**
   * The Send API: one message to a person (recipient.id, their PSID) or a
   * private reply to a comment (recipient.comment_id). The Page token goes in
   * the Authorization header like every other call, never in the URL.
   * Graph accepts "Authorization: Bearer" for Page tokens; the Send API page
   * itself would not render during research and shows access_token as a query
   * parameter, which we deliberately don't use (UNVERIFIED live).
   */
  async sendMessage(pageId: string, body: SendMessageBody): Promise<SendMessageResult> {
    const res = await this.call<SendMessageResult>("POST", `${pageId}/messages`, undefined, body as unknown as Record<string, unknown>);
    if (!res?.message_id) throw new MetaApiError("Graph POST :id/messages: no message_id in the answer", 200, undefined, undefined, "transient");
    return res;
  }

  /**
   * A person's name as the Page may see it (User Profile API, GET /{PSID}). Webhook messages carry
   * no names, so a new DM thread asks once. first_name/last_name are the documented fields.
   */
  async profileName(psid: string): Promise<string | undefined> {
    const res = await this.call<{ first_name?: string; last_name?: string }>("GET", psid, { fields: "first_name,last_name" });
    return [res.first_name, res.last_name].filter(Boolean).join(" ").trim() || undefined;
  }

  /** The Page's Messenger (or, with platform "instagram", its IG account's) conversations, most recently active first. */
  async conversations(pageId: string, limit = 25, platform: "messenger" | "instagram" = "messenger"): Promise<GraphConversation[]> {
    const res = await this.call<{ data: GraphConversation[] }>("GET", `${pageId}/conversations`, { platform, fields: "id,updated_time,participants", limit });
    return res.data ?? [];
  }

  /**
   * A conversation's newest messages. Meta only gives details for the 20 most
   * recent messages of a thread; older ones answer "deleted", so 20 is the cap.
   */
  async conversationMessages(conversationId: string, limit = 20): Promise<GraphMessage[]> {
    const res = await this.call<GraphConversation>("GET", conversationId, {
      fields: `messages.limit(${Math.min(limit, 20)}){id,created_time,from,to,message,attachments}`,
    });
    return res.messages?.data ?? [];
  }

  // ── Instagram (with the linked Page's token; this client is created with target "instagram") ──

  /** The IG professional account linked to a Page, if any (GET /{page-id}?fields=instagram_business_account). */
  async linkedInstagram(pageId: string): Promise<LinkedInstagram | null> {
    const res = await this.call<{ instagram_business_account?: LinkedInstagram }>("GET", pageId, { fields: "instagram_business_account{id,username,name}" });
    const ig = res.instagram_business_account;
    return ig?.id && /^\d{1,40}$/.test(ig.id) ? ig : null;
  }

  /** The IG account's newest media, newest first (no stories; at most 10K items exist on the edge). */
  async igMedia(igUserId: string, limit = 25): Promise<IgMedia[]> {
    const res = await this.call<{ data: IgMedia[] }>("GET", `${igUserId}/media`, { fields: "id,caption,permalink,timestamp,media_product_type,comments_count", limit });
    return res.data ?? [];
  }

  igMediaInfo(mediaId: string): Promise<IgMedia> {
    return this.call<IgMedia>("GET", mediaId, { fields: "id,caption,permalink,timestamp" });
  }

  /**
   * A media item's comments: top-level ones with their replies nested (the IG
   * edge returns top-level comments only). Newest first is what Meta returns
   * (UNVERIFIED ordering); the caller filters by time, so order doesn't matter.
   */
  async igComments(mediaId: string, max = 300): Promise<IgComment[]> {
    const out: IgComment[] = [];
    let after: string | undefined;
    while (out.length < max) {
      const res = await this.call<{ data: IgComment[]; paging?: { cursors?: { after?: string }; next?: string } }>("GET", `${mediaId}/comments`, {
        fields: "id,text,timestamp,username,from{id,username},hidden,parent_id,replies{id,text,timestamp,username,from{id,username},hidden,parent_id}",
        limit: 50,
        after,
      });
      out.push(...(res.data ?? []));
      after = res.paging?.next ? res.paging.cursors?.after : undefined;
      if (!after) break;
    }
    return out;
  }

  /** Replies to an IG comment as the account: returns the new comment's id. */
  async igReply(commentId: string, message: string): Promise<string> {
    const res = await this.call<{ id: string }>("POST", `${commentId}/replies`, undefined, { message });
    if (!res?.id) throw new MetaApiError("Graph POST :id/replies: no id in the answer", 200, undefined, undefined, "transient");
    return res.id;
  }

  /** Hides or shows an IG comment (only the media owner can; their own comments can't be hidden). */
  igSetHidden(commentId: string, hidden: boolean): Promise<{ success: boolean }> {
    return this.call("POST", commentId, undefined, { hide: hidden });
  }

  /** A person's name as the IG account may see it (IG User Profile API, GET /{IGSID}?fields=name,username). */
  async igProfileName(igsid: string): Promise<string | undefined> {
    const res = await this.call<{ name?: string; username?: string }>("GET", igsid, { fields: "name,username" });
    return res.name?.trim() || (res.username ? `@${res.username}` : undefined);
  }
}

// ── Facebook Login (connecting a Page) ──

export type MetaAppConfig = { appId: string; appSecret: string; redirectUri: string };

/** The Meta app Missive connects through, from META_APP_ID / META_APP_SECRET; null until both are set. */
export function metaAppConfig(): MetaAppConfig | null {
  const appId = process.env.META_APP_ID?.trim();
  const appSecret = process.env.META_APP_SECRET?.trim();
  if (!appId || !appSecret) return null;
  const base = (process.env.APP_URL ?? "").replace(/\/$/, "");
  return { appId, appSecret, redirectUri: `${base}/api/v1/social/meta/callback` };
}

/** Where to send the person to let Missive act for their Pages. */
export function metaLoginUrl(config: MetaAppConfig, state: string, scopes: string[]): string {
  const u = new URL(`https://www.facebook.com/${graphVersion()}/dialog/oauth`);
  u.searchParams.set("client_id", config.appId);
  u.searchParams.set("redirect_uri", config.redirectUri);
  u.searchParams.set("state", state);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("scope", scopes.join(","));
  return u.toString();
}

/**
 * Trades the login's code for a long-lived user token (about 60 days). Page
 * tokens fetched with it (managedPages) don't expire; a password change or
 * removed role still revokes them (error 190 → reconnect).
 */
export async function exchangeMetaCode(config: MetaAppConfig, code: string, fetchImpl: Fetch = fetch): Promise<string> {
  const token = async (params: Record<string, string>) =>
    trackSocial("facebook", async () => {
      const response = await fetchImpl(`${GRAPH}/${graphVersion()}/oauth/access_token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: config.appId, client_secret: config.appSecret, ...params }),
        signal: AbortSignal.timeout(20_000),
      });
      const json = (await response.json().catch(() => null)) as { access_token?: string; error?: { message?: string; code?: number; error_subcode?: number } } | null;
      if (!response.ok || !json?.access_token) {
        const e = json?.error;
        throw new MetaApiError(`Facebook sign-in: ${(e?.message ?? `HTTP ${response.status}`).slice(0, 200)}`, response.status, e?.code, e?.error_subcode, classifyMetaError(response.status, e?.code, e?.error_subcode));
      }
      return json.access_token;
    });
  const short = await token({ redirect_uri: config.redirectUri, code });
  return token({ grant_type: "fb_exchange_token", fb_exchange_token: short });
}
