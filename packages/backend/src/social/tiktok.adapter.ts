import { SocialRuleError, type AdapterContext, type PerformResult, type PlatformAdapter, type ThreadInfo } from "./platform";
import type { OutboxRow } from "./social-outbox";
import type { SocialItem } from "./social-types";
import {
  refreshTikTokToken,
  subscribeTikTokWebhook,
  TikTokApi,
  TikTokApiError,
  tiktokOAuthConfig,
  tiktokWebhookConfig,
  TT_COMMENT_MAX_CHARS,
  TT_ID,
  ttTime,
  type TtComment,
  type TtVideo,
} from "./tiktok-api";
import { normalizeTtComment, videoUrl } from "./tiktok-normalize";

/** A connected TikTok business account's credentials (connectors.credentials, sealed for the team). */
export type TikTokCredentials = {
  /** open_id from the token answer: business_id in every call. */
  businessId: string;
  accessToken: string;
  /** Epoch ms the access token stops working (a day after it was issued). */
  expiresAt: number;
  refreshToken?: string;
  /** Epoch ms the refresh token ends: a year from the first grant; refreshing doesn't extend it. */
  refreshTokenExpiresAt?: number;
  scope?: string;
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Refresh the access token this long before it ends (it lasts a day; maintain runs every poll). */
export const TT_REFRESH_AHEAD_MS = 2 * HOUR;
/** Re-assert the app's comment webhook subscription this often (it is app-wide; cheap and idempotent). */
export const TT_WEBHOOK_EVERY_MS = DAY;

/** Videos read per poll, and how old a video may be to have its comments re-read (the webhook covers older ones). */
const POLL_VIDEOS = 10;
const POLL_VIDEO_AGE_MS = 30 * DAY;
const BACKFILL_VIDEOS = 20;
const BACKFILL_VIDEO_AGE_MS = 90 * DAY;
/** Pages of 30 comments read per video. */
const POLL_COMMENT_PAGES = 2;
const BACKFILL_COMMENT_PAGES = 5;
/** Reply lists read per poll, at most. */
const REPLY_FETCHES = 10;

/** Refuses text TikTok would refuse anyway (checked when queued and again when sent). */
export function checkTtText(text: string | undefined): void {
  if (!text?.trim()) throw new SocialRuleError("Nothing to send");
  if ([...text].length > TT_COMMENT_MAX_CHARS) throw new SocialRuleError(`TikTok comments are at most ${TT_COMMENT_MAX_CHARS.toLocaleString("en")} characters.`);
}

const auth = (message: string) => Object.assign(new Error(message), { kind: "auth" as const });

/** When the grant ends (the refresh token's year), or the access token's end without a refresh token. */
export function ttGrantEndsAt(c: Partial<TikTokCredentials>): number | null {
  if (typeof c.refreshTokenExpiresAt === "number") return c.refreshTokenExpiresAt;
  if (!c.refreshToken && typeof c.expiresAt === "number") return c.expiresAt;
  return null;
}

/**
 * TikTok business account comments (Phase 6), through the TikTok API for
 * Business (Accounts API) on the account's own videos.
 *
 * - Reply: a reply under the thread's top-level comment.
 * - Comment: a new top-level comment on one of the account's videos.
 * - Hide / unhide: anyone's comment on the account's videos.
 * - Delete: the account's own comments only (TikTok deletes no one else's;
 *   hide those instead).
 * - Like.
 * - No pin: the API reports `pinned` but has no pin endpoint.
 * - No DMs: TikTok's Business Messaging API is a gated beta (intake form and
 *   a Data Security & Privacy review; not for EEA/CH/UK accounts), not built.
 *
 * Comments come in through the app's comment.update webhook (edge
 * /hooks/social/tiktok, within about 5 minutes); poll() reconciles the recent
 * videos' comments every 15 minutes in case a webhook was missed, and is the
 * only way in until TIKTOK_WEBHOOK_URL is set. maintain() keeps the day-long
 * access token fresh and the app's webhook subscription in place.
 */
export class TikTokAdapter implements PlatformAdapter {
  readonly platform = "tiktok" as const;
  readonly actions = ["reply", "comment", "hide", "delete", "like"] as const;
  /**
   * Every 15 minutes: one video list and at most 10 comment lists (plus up to
   * 10 reply lists) per poll. TikTok's per-endpoint limits aren't published
   * for these endpoints; a 40100 answer backs off.
   */
  readonly pollEveryMs = 15 * MINUTE;

  /** Reply counts seen per comment, so replies are only re-read when they grew. In memory; dedupe absorbs a re-read after a restart. */
  private readonly replyCounts = new Map<string, number>();

  constructor(
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  /** The access token, refreshed (and saved, with the new refresh token) when it's about to end. */
  private tokenFor(ctx: AdapterContext) {
    return async (fresh = false): Promise<string> => {
      const c = ctx.credentials as Partial<TikTokCredentials>;
      const now = this.now();
      if (!fresh && c.accessToken && (c.expiresAt ?? 0) > now + MINUTE) return c.accessToken;
      if (!c.refreshToken) throw auth("TikTok's sign-in for this account ended; reconnect it");
      if (typeof c.refreshTokenExpiresAt === "number" && c.refreshTokenExpiresAt <= now) throw auth("TikTok asks for a new sign-in every year; reconnect this account");
      const config = tiktokOAuthConfig();
      if (!config) throw Object.assign(new Error("TikTok isn't set up on this server (TIKTOK_APP_ID, TIKTOK_APP_SECRET)"), { kind: "policy" });
      // A refused refresh (expired, revoked) → kind auth → needs_reauth.
      const t = await refreshTikTokToken(config, c.refreshToken, this.fetchImpl);
      const next: TikTokCredentials = {
        businessId: c.businessId ?? ctx.account.externalId,
        accessToken: t.access_token,
        expiresAt: now + (t.expires_in ?? 86_400) * 1000,
        // TikTok answers with a refresh token every time: keep the newest.
        refreshToken: t.refresh_token ?? c.refreshToken,
        // Its remaining life shrinks with each refresh (not extended): take what TikTok says.
        refreshTokenExpiresAt: t.refresh_token_expires_in ? now + t.refresh_token_expires_in * 1000 : c.refreshTokenExpiresAt,
        scope: t.scope ?? c.scope,
      };
      ctx.credentials = next;
      await ctx.saveCredentials(next);
      return next.accessToken;
    };
  }

  /** The account's API client. */
  api(ctx: AdapterContext): TikTokApi {
    const c = ctx.credentials as Partial<TikTokCredentials>;
    if (!c?.accessToken && !c?.refreshToken) throw auth("This TikTok account has no sign-in; reconnect it");
    return new TikTokApi(this.tokenFor(ctx), c.businessId ?? ctx.account.externalId, this.fetchImpl);
  }

  async perform(ctx: AdapterContext, row: OutboxRow, thread: ThreadInfo): Promise<PerformResult> {
    const api = this.api(ctx);
    const p = row.payload;
    const video = thread?.postId && TT_ID.test(thread.postId) ? thread.postId : null;
    switch (row.kind) {
      case "reply": {
        checkTtText(p.text);
        // Under the thread's top-level comment, on its video.
        const parent = thread?.threadKey || p.targetId;
        if (!TT_ID.test(parent ?? "") || !video) throw new SocialRuleError("That isn't a TikTok comment on one of the account's videos");
        return { platformId: await api.reply(video, parent, p.text!) };
      }
      case "comment":
        checkTtText(p.text);
        if (!TT_ID.test(p.targetId)) throw new SocialRuleError("That isn't a TikTok video");
        return { platformId: await api.createComment(p.targetId, p.text!) };
      case "hide":
        if (!TT_ID.test(p.targetId) || !video) throw new SocialRuleError("That isn't a TikTok comment on one of the account's videos");
        await api.hide(video, p.targetId, p.hidden !== false);
        return {};
      case "delete":
        if (!TT_ID.test(p.targetId)) throw new SocialRuleError("That isn't a TikTok comment");
        await api.deleteComment(p.targetId);
        return {};
      case "like":
        if (!TT_ID.test(p.targetId)) throw new SocialRuleError("That isn't a TikTok comment");
        await api.like(p.targetId);
        return {};
      default:
        throw Object.assign(new Error(`TikTok can't do "${row.kind}"`), { kind: "invalid" });
    }
  }

  /**
   * Upkeep before each poll:
   * 1. The yearly re-sign-in: once the grant has ended nothing works (auth: reconnect).
   * 2. The day-long access token is refreshed 2 hours before it ends.
   * 3. The app's comment webhook subscription is re-asserted once a day when
   *    TIKTOK_WEBHOOK_URL is set (it's app-wide, so every account's upkeep
   *    keeps it; an update is idempotent). A refusal doesn't stop polling;
   *    Settings shows why.
   */
  async maintain(ctx: AdapterContext): Promise<void> {
    const now = this.now();
    const c = ctx.credentials as Partial<TikTokCredentials>;
    const grantEnd = ttGrantEndsAt(c);
    if (grantEnd !== null && grantEnd <= now) throw auth("TikTok asks for a new sign-in every year (or when the token ends); reconnect this account");
    if (c.refreshToken && (c.expiresAt ?? 0) - now < TT_REFRESH_AHEAD_MS) await this.tokenFor(ctx)(true);
    const state = ctx.account.state ?? {};
    const set = (patch: Record<string, unknown>) => ctx.updateState(() => patch).then((s) => void (ctx.account.state = s));
    if (grantEnd !== null && state.grantExpiresAt !== new Date(grantEnd).toISOString()) await set({ grantExpiresAt: new Date(grantEnd).toISOString() });

    const webhook = tiktokWebhookConfig();
    const config = tiktokOAuthConfig();
    if (!webhook || !config) {
      if (state.subscriptionStatus !== "not_configured") await set({ subscriptionStatus: "not_configured", subscriptionError: null });
      return;
    }
    const checkedAt = typeof state.subscriptionCheckedAt === "string" ? Date.parse(state.subscriptionCheckedAt) || 0 : 0;
    if (state.subscriptionStatus === "active" && state.subscriptionUrl === webhook.url && now - checkedAt < TT_WEBHOOK_EVERY_MS) return;
    try {
      await subscribeTikTokWebhook(config, webhook.url, this.fetchImpl);
      await set({ subscriptionStatus: "active", subscriptionUrl: webhook.url, subscriptionCheckedAt: new Date(now).toISOString(), subscriptionError: null });
      if (!ctx.account.subscribedAt) {
        await ctx.setWebhookExpiry?.(new Date(now), null);
        ctx.account.subscribedAt = new Date(now).toISOString();
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      await set({ subscriptionStatus: "error", subscriptionCheckedAt: new Date(now).toISOString(), subscriptionError: message.slice(0, 200) });
    }
  }

  /**
   * The account's recent videos' comments since the cursor (a missed webhook,
   * the backfill, or no webhook at all): comments of the 10 newest videos from
   * the last 30 days (20 from the last 90 when backfilling), newest first and
   * read until older than the cursor, and a comment's replies when its count
   * changed.
   *
   * UNVERIFIED live: the video list's parameters and fields, and where cursor
   * and has_more sit in the answers (read from data).
   */
  async poll(ctx: AdapterContext, since: Date): Promise<SocialItem[]> {
    const api = this.api(ctx);
    const businessId = ctx.account.externalId;
    const username = typeof ctx.account.state?.username === "string" ? ctx.account.state.username : null;
    const now = this.now();
    const backfill = now - since.getTime() > DAY;
    const { videos } = await api.videos(backfill ? BACKFILL_VIDEOS : POLL_VIDEOS);
    const recent = videos.filter((v) => {
      const t = ttTime(v.create_time);
      return !Number.isFinite(t) || t >= now - (backfill ? BACKFILL_VIDEO_AGE_MS : POLL_VIDEO_AGE_MS);
    });
    const items = new Map<string, SocialItem>();
    const seen = new Map<string, number>();
    let fetches = 0;
    const add = (comment: TtComment, video: TtVideo) => {
      const item = normalizeTtComment(businessId, { ...comment, video_id: comment.video_id ?? video.item_id }, { id: video.item_id, url: videoUrl(video.item_id, video, username), caption: video.caption ?? video.video_description });
      if (item && Date.parse(item.at) >= since.getTime() && !items.has(item.messageId)) items.set(item.messageId, item);
      return item;
    };
    for (const video of recent) {
      const top: TtComment[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < (backfill ? BACKFILL_COMMENT_PAGES : POLL_COMMENT_PAGES); page++) {
        const res = await api.comments(video.item_id, { cursor });
        top.push(...res.comments);
        // Newest first: once a page reaches back past the cursor, the rest is older.
        const oldest = Math.min(...res.comments.map((c) => ttTime(c.create_time)).filter(Number.isFinite));
        if (!res.hasMore || !res.comments.length || res.cursor === undefined || oldest < since.getTime()) break;
        cursor = res.cursor;
      }
      for (const comment of top) {
        const item = add(comment, video);
        if (!item || item.parentId) continue;
        const total = typeof comment.replies === "number" ? comment.replies : 0;
        const key = `${ctx.account.id}:${item.messageId}`;
        if (total <= 0 || this.replyCounts.get(key) === total || fetches >= REPLY_FETCHES) continue;
        // A hidden comment's replies can't be listed.
        if (comment.status && comment.status !== "PUBLIC") continue;
        fetches++;
        try {
          const replies = await api.replies(video.item_id, item.messageId);
          for (const r of replies.comments) add(r, video);
          seen.set(key, total);
        } catch (e) {
          if (e instanceof TikTokApiError && (e.kind === "auth" || e.kind === "rate_limit" || e.kind === "transient")) throw e;
        }
      }
    }
    if (this.replyCounts.size > 5000) this.replyCounts.clear();
    for (const [key, n] of seen) this.replyCounts.set(key, n);
    return [...items.values()];
  }
}
