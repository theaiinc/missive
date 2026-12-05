import { SocialRuleError, type AdapterContext, type PerformResult, type PlatformAdapter, type ThreadInfo } from "./platform";
import type { OutboxRow } from "./social-outbox";
import type { SocialItem } from "./social-types";
import { GoogleApiError, refreshGoogleToken, youtubeOAuthConfig, YouTubeApi, YT_COMMENT_MAX_CHARS, type YtComment, type YtCommentThread } from "./youtube-api";
import { normalizeYtThread } from "./youtube-normalize";
import { chargeQuota, exhaustedQuota, type QuotaState } from "./youtube-quota";

/**
 * A connected YouTube channel's credentials (connectors.credentials, sealed
 * for the team). The refresh token is what matters; the access token is a
 * one-hour shortcut, refreshed (and saved) when it is about to expire.
 */
export type YouTubeCredentials = {
  channelId: string;
  accessToken: string;
  refreshToken: string;
  /** Epoch ms the access token stops working. */
  expiresAt: number;
  scope?: string;
};

/** Pages of comment threads read per poll (100 threads each), and per backfill. */
const POLL_PAGES = 2;
const BACKFILL_PAGES = 10;
/** comments.list calls (a thread's full replies) per poll, at most. */
const REPLY_FETCHES = 10;
/** A thread's replies read at most this many pages deep. */
const REPLY_PAGES = 3;

/** Refuses text YouTube would refuse anyway (checked when queued and again when sent). */
export function checkYtText(text: string | undefined): void {
  if (!text?.trim()) throw new SocialRuleError("Nothing to send");
  if ([...text].length > YT_COMMENT_MAX_CHARS) throw new SocialRuleError(`YouTube comments are at most ${YT_COMMENT_MAX_CHARS.toLocaleString("en")} characters.`);
}

/**
 * YouTube comments (Phase 4): a channel's comments, through the YouTube Data
 * API v3 with its own Google OAuth client (youtube.force-ssl).
 *
 * - Reply: comments.insert with parentId (the thread's top-level comment).
 * - Comment: commentThreads.insert on one of the channel's videos.
 * - Hide: setModerationStatus heldForReview (and published to show it again).
 * - Delete: comments.delete for the channel's own comments; anyone else's is
 *   rejected (setModerationStatus rejected), which removes it from the video.
 * - No like (the API can't), no DMs (YouTube has none).
 *
 * No webhooks for comments, so poll() is the only way in: every 5 minutes,
 * commentThreads?allThreadsRelatedToChannelId&order=time since the cursor.
 * Each call is charged to the quota meter (youtube-quota.ts) first, tracked
 * in Argus as "youtube", and carries the token only in its Authorization header.
 */
export class YouTubeAdapter implements PlatformAdapter {
  readonly platform = "youtube" as const;
  readonly actions = ["reply", "comment", "hide", "delete"] as const;
  /**
   * Every 5 minutes (the plan's "within about 5 minutes"): 288 polls a day at
   * 1-3 units each (one commentThreads page, a videos.list for new videos, a
   * few comments.list for busy threads) is roughly 300-900 of the 10,000
   * units, leaving the rest (and the 1,000-unit reserve) for about 180 replies.
   */
  readonly pollEveryMs = 5 * 60_000;

  /** Reply counts seen per thread, so a thread's full replies are only re-read when it grew. In memory: after a restart they're read once more (dedupe absorbs it). */
  private readonly replyCounts = new Map<string, number>();
  /** Video id → title (titles rarely change; one videos.list per new video batch). */
  private readonly titles = new Map<string, string>();

  constructor(
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  /** The account's API client: refreshes the access token when needed (and saves it), charges the quota meter for each call. */
  api(ctx: AdapterContext): YouTubeApi {
    const creds = () => ctx.credentials as Partial<YouTubeCredentials>;
    if (!creds()?.refreshToken && !creds()?.accessToken) throw Object.assign(new Error("This YouTube channel has no Google sign-in; reconnect it"), { kind: "auth" });
    const token = async (fresh = false) => {
      const c = creds();
      if (!fresh && c.accessToken && (c.expiresAt ?? 0) > this.now() + 60_000) return c.accessToken;
      const config = youtubeOAuthConfig();
      if (!config) throw Object.assign(new Error("YouTube isn't set up on this server (YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET)"), { kind: "policy" });
      if (!c.refreshToken) throw Object.assign(new Error("This YouTube channel has no refresh token; reconnect it"), { kind: "auth" });
      // invalid_grant (revoked, unused for 6 months, a Testing project's 7 days) → kind auth → needs_reauth.
      const t = await refreshGoogleToken(config, c.refreshToken, this.fetchImpl);
      const next: YouTubeCredentials = {
        channelId: c.channelId ?? ctx.account.externalId,
        accessToken: t.access_token,
        refreshToken: t.refresh_token ?? c.refreshToken,
        expiresAt: this.now() + (t.expires_in ?? 3600) * 1000,
        scope: t.scope ?? c.scope,
      };
      ctx.credentials = next;
      await ctx.saveCredentials(next);
      return next.accessToken;
    };
    return new YouTubeApi(
      token,
      {
        charge: async (_method, units, write) => {
          await ctx.updateState((state) => chargeQuota(state as QuotaState, units, this.now(), { write }));
        },
        exhausted: async () => {
          await ctx.updateState((state) => exhaustedQuota(state as QuotaState, this.now()));
        },
      },
      this.fetchImpl,
    );
  }

  async perform(ctx: AdapterContext, row: OutboxRow, thread: ThreadInfo): Promise<PerformResult> {
    const api = this.api(ctx);
    const p = row.payload;
    switch (row.kind) {
      case "reply":
        // Text only; a reply always goes under the thread's top-level comment (YouTube threads are one level deep).
        checkYtText(p.text);
        return { platformId: await api.reply(thread?.threadKey || p.targetId, p.text!) };
      case "comment":
        checkYtText(p.text);
        return { platformId: await api.comment(p.targetId, p.text!) };
      case "hide":
        // Held for review hides it from the video until it's published again; rejected would remove it for good.
        await api.setModerationStatus([p.targetId], p.hidden !== false ? "heldForReview" : "published");
        return {};
      case "delete":
        // Only the author can delete a comment; the channel owner can reject anyone's, which removes it.
        if (p.own) await api.deleteComment(p.targetId);
        else await api.setModerationStatus([p.targetId], "rejected");
        return {};
      default:
        throw Object.assign(new Error(`YouTube can't do "${row.kind}"`), { kind: "invalid" });
    }
  }

  /**
   * The channel's comment threads since the cursor, newest first. A thread's
   * own `replies` carries only some replies; when a thread has more replies
   * than that and its count changed since the last poll, comments.list reads
   * them all (capped per poll for the quota).
   *
   * UNVERIFIED live: whether order=time sorts threads by the top-level
   * comment's time or by their latest reply. If by the top-level comment, a new
   * reply under a thread older than the pages read here is missed until that
   * thread is in view again; the reply-count check covers the 100-200 newest threads.
   */
  async poll(ctx: AdapterContext, since: Date): Promise<SocialItem[]> {
    const api = this.api(ctx);
    const channelId = ctx.account.externalId;
    const backfill = this.now() - since.getTime() > 86_400_000;
    const threads: YtCommentThread[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < (backfill ? BACKFILL_PAGES : POLL_PAGES); page++) {
      const res = await api.commentThreads(channelId, pageToken);
      const batch = res?.items ?? [];
      threads.push(...batch);
      pageToken = res?.nextPageToken;
      // Newest first: once a page ends before the cursor, the next pages are older still.
      const oldest = Math.min(...batch.map((t) => Date.parse(t.snippet?.topLevelComment?.snippet?.publishedAt ?? "") || 0));
      if (!pageToken || !batch.length || oldest < since.getTime()) break;
    }
    await this.fillTitles(api, threads);

    const items = new Map<string, SocialItem>();
    let fetches = 0;
    // Remembered only once the whole poll worked (a failed poll keeps its cursor, so it must re-read them).
    const seen = new Map<string, number>();
    for (const t of threads) {
      const total = t.snippet?.totalReplyCount ?? 0;
      const carried = t.replies?.comments?.length ?? 0;
      const key = `${ctx.account.id}:${t.id}`;
      let extra: YtComment[] = [];
      if (total <= carried) seen.set(key, total);
      else if (this.replyCounts.get(key) !== total && fetches < REPLY_FETCHES) {
        fetches++;
        extra = await this.allReplies(api, t.snippet?.topLevelComment?.id ?? t.id);
        seen.set(key, total);
      }
      const videoId = t.snippet?.videoId ?? t.snippet?.topLevelComment?.snippet?.videoId;
      for (const item of normalizeYtThread(channelId, t, since, videoId ? this.titles.get(videoId) : undefined, extra)) items.set(item.messageId, item);
    }
    if (this.replyCounts.size > 5000) this.replyCounts.clear();
    for (const [key, count] of seen) this.replyCounts.set(key, count);
    return [...items.values()];
  }

  private async allReplies(api: YouTubeApi, parentId: string): Promise<YtComment[]> {
    const out: YtComment[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < REPLY_PAGES; page++) {
      const res = await api.replies(parentId, pageToken);
      out.push(...(res?.items ?? []));
      pageToken = res?.nextPageToken;
      if (!pageToken) break;
    }
    return out;
  }

  /** The titles of videos not seen before (one videos.list per 50); best effort, a thread files without one. */
  private async fillTitles(api: YouTubeApi, threads: YtCommentThread[]) {
    const unknown = [...new Set(threads.map((t) => t.snippet?.videoId).filter((v): v is string => !!v && !this.titles.has(v)))];
    for (let i = 0; i < unknown.length && i < 100; i += 50) {
      try {
        for (const v of await api.videos(unknown.slice(i, i + 50))) if (v.snippet?.title) this.titles.set(v.id, v.snippet.title);
      } catch (e) {
        // The quota or Google refusing a title isn't worth failing the poll; an auth failure still is.
        if (e instanceof GoogleApiError && e.kind === "auth") throw e;
        break;
      }
    }
    if (this.titles.size > 5000) this.titles.clear();
  }
}
