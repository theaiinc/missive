import { SocialRuleError, type AdapterContext, type PerformResult, type PlatformAdapter, type ThreadInfo } from "./platform";
import type { OutboxRow } from "./social-outbox";
import type { SocialItem } from "./social-types";
import {
  LI_COMMENT_MAX_CHARS,
  LinkedInApi,
  LinkedInApiError,
  linkedinOAuthConfig,
  linkedinWebhookConfig,
  parseCommentUrn,
  POST_URN,
  refreshLinkedInToken,
  type LiComment,
  type LiPost,
} from "./linkedin-api";
import { normalizeLiComment } from "./linkedin-normalize";

/**
 * A connected LinkedIn organization's credentials (connectors.credentials,
 * sealed for the team): the token of the admin who connected it (LinkedIn
 * acts for a member, as the organization).
 */
export type LinkedInCredentials = {
  orgUrn: string;
  /** The admin who signed in (the webhook subscription is theirs). */
  personUrn: string | null;
  accessToken: string;
  /** Epoch ms the access token stops working (60 days after it was issued). */
  expiresAt: number;
  /** Only for apps LinkedIn gave programmatic refresh tokens. */
  refreshToken?: string;
  /** Epoch ms the refresh token ends: 365 days from the first sign-in, not extended by refreshing. */
  refreshTokenExpiresAt?: number;
  scope?: string;
};

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Refresh the access token this long before it ends (it lasts 60 days; maintain runs every poll). */
export const LI_REFRESH_AHEAD_MS = 7 * DAY;
/** Re-subscribe this long before the webhook subscription ends. */
export const LI_RENEW_BEFORE_MS = 7 * DAY;
/** Check the subscription still exists this often (LinkedIn drops it when the admin loses their role). */
export const LI_CHECK_EVERY_MS = 12 * HOUR;

/** Posts read per poll, and how old a post may be to have its comments re-read (the webhook covers older ones). */
const POLL_POSTS = 10;
const POLL_POST_AGE_MS = 30 * DAY;
const BACKFILL_POSTS = 50;
const BACKFILL_POST_AGE_MS = 90 * DAY;
/** Pages of 100 comments read per post. */
const POLL_COMMENT_PAGES = 2;
const BACKFILL_COMMENT_PAGES = 5;
/** Reply lists (a comment's nested comments) read per poll, at most. */
const REPLY_FETCHES = 10;

/** Refuses text LinkedIn would refuse anyway (checked when queued and again when sent). */
export function checkLiText(text: string | undefined): void {
  if (!text?.trim()) throw new SocialRuleError("Nothing to send");
  if ([...text].length > LI_COMMENT_MAX_CHARS) throw new SocialRuleError(`LinkedIn comments are at most ${LI_COMMENT_MAX_CHARS.toLocaleString("en")} characters.`);
}

const auth = (message: string) => Object.assign(new Error(message), { kind: "auth" as const });

/** When the member's grant ends: the refresh token's end, or (without one) the access token's. */
export function grantEndsAt(c: Partial<LinkedInCredentials>): number | null {
  if (typeof c.refreshTokenExpiresAt === "number") return c.refreshTokenExpiresAt;
  if (!c.refreshToken && typeof c.expiresAt === "number") return c.expiresAt;
  return null;
}

/** A subscription's expiresAt (epoch ms as a string or number), or null. */
function expiryOf(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d{10,16}$/.test(v) ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * LinkedIn company Page comments (Phase 5), through the Community Management
 * API as the organization.
 *
 * - Reply: a nested comment under the thread's top-level comment.
 * - Comment: a new comment on one of the organization's posts.
 * - Delete: the organization's own comments only (the API deletes as the
 *   actor; others' comments can't be removed or hidden through it).
 * - No hide (the API has none), no like (the Reactions API isn't in our
 *   researched surface; left out), no DMs (LinkedIn has no Page DM API).
 *
 * Comments come in through the ORGANIZATION_SOCIAL_ACTION_NOTIFICATIONS
 * webhook (edge /hooks/social/linkedin); poll() reconciles the recent posts'
 * comments every 30 minutes in case a webhook was missed, and is the only way
 * in until LINKEDIN_APP_ID is set. maintain() keeps the access token fresh
 * and the webhook subscription alive.
 */
export class LinkedInAdapter implements PlatformAdapter {
  readonly platform = "linkedin" as const;
  readonly actions = ["reply", "comment", "delete"] as const;
  /**
   * Every 30 minutes: LinkedIn doesn't publish its limits (per app and per
   * member, daily; Developer Portal > Analytics shows them), and webhooks are
   * the main way in. A poll is 1 posts call, one comments call per recent post
   * (at most 10) and at most 10 reply lists: about 1,000 calls a day at worst.
   */
  readonly pollEveryMs = 30 * 60_000;

  /** Reply counts seen per comment, so a comment's replies are only re-read when it grew. In memory; dedupe absorbs a re-read after a restart. */
  private readonly replyCounts = new Map<string, number>();

  constructor(
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  /** The access token, refreshed (and saved) when it's about to end and a refresh token exists. */
  private tokenFor(ctx: AdapterContext) {
    return async (fresh = false): Promise<string> => {
      const c = ctx.credentials as Partial<LinkedInCredentials>;
      const now = this.now();
      if (!fresh && c.accessToken && (c.expiresAt ?? 0) > now + 60_000) return c.accessToken;
      if (!c.refreshToken) throw auth("LinkedIn's sign-in for this Page ended; reconnect it");
      if (typeof c.refreshTokenExpiresAt === "number" && c.refreshTokenExpiresAt <= now) throw auth("LinkedIn asks for a new sign-in every year; reconnect this Page");
      const config = linkedinOAuthConfig();
      if (!config) throw Object.assign(new Error("LinkedIn isn't set up on this server (LINKEDIN_CLIENT_ID, LINKEDIN_CLIENT_SECRET)"), { kind: "policy" });
      // A refused refresh (expired, revoked) → kind auth → needs_reauth.
      const t = await refreshLinkedInToken(config, c.refreshToken, this.fetchImpl);
      const next: LinkedInCredentials = {
        orgUrn: c.orgUrn ?? ctx.account.externalId,
        personUrn: c.personUrn ?? null,
        accessToken: t.access_token,
        expiresAt: now + (t.expires_in ?? 60 * 86_400) * 1000,
        refreshToken: t.refresh_token ?? c.refreshToken,
        // The refresh token's year runs from the first sign-in; keep the end we know unless LinkedIn says otherwise.
        refreshTokenExpiresAt: t.refresh_token_expires_in ? now + t.refresh_token_expires_in * 1000 : c.refreshTokenExpiresAt,
        scope: t.scope ?? c.scope,
      };
      ctx.credentials = next;
      await ctx.saveCredentials(next);
      return next.accessToken;
    };
  }

  /** The account's API client. */
  api(ctx: AdapterContext): LinkedInApi {
    const c = ctx.credentials as Partial<LinkedInCredentials>;
    if (!c?.accessToken && !c?.refreshToken) throw auth("This LinkedIn Page has no sign-in; reconnect it");
    return new LinkedInApi(this.tokenFor(ctx), this.fetchImpl);
  }

  async perform(ctx: AdapterContext, row: OutboxRow, thread: ThreadInfo): Promise<PerformResult> {
    const api = this.api(ctx);
    const org = ctx.account.externalId;
    const p = row.payload;
    switch (row.kind) {
      case "reply": {
        checkLiText(p.text);
        // Under the thread's top-level comment (LinkedIn nests one level), on the post it's under.
        const parent = parseCommentUrn(thread?.threadKey || p.targetId);
        if (!parent) throw new SocialRuleError("That isn't a LinkedIn comment");
        const post = thread?.postId && POST_URN.test(thread.postId) ? thread.postId : parent.parent;
        return { platformId: await api.createComment(org, post, p.text!, parent.urn) };
      }
      case "comment":
        checkLiText(p.text);
        if (!POST_URN.test(p.targetId)) throw new SocialRuleError("That isn't a LinkedIn post");
        return { platformId: await api.createComment(org, p.targetId, p.text!) };
      case "delete": {
        const target = parseCommentUrn(p.targetId);
        if (!target) throw new SocialRuleError("That isn't a LinkedIn comment");
        // The comment's post (share or ugcPost) is the documented path target; the activity in its URN otherwise.
        const post = thread?.postId && POST_URN.test(thread.postId) ? thread.postId : target.parent;
        await api.deleteComment(org, post, target.commentId);
        return {};
      }
      default:
        throw Object.assign(new Error(`LinkedIn can't do "${row.kind}"`), { kind: "invalid" });
    }
  }

  /**
   * Upkeep before each poll:
   * 1. The yearly re-sign-in: once the grant has ended nothing works (auth: the account asks for a reconnect).
   * 2. The access token is refreshed a week before its 60 days end (with a refresh token).
   * 3. The webhook subscription is checked every 12 h and re-subscribed when
   *    it's gone, and renewed in the week before it ends. A subscription lives
   *    only as long as the member's grant, so renewing near the grant's end
   *    can't push it further: it's then marked "expiring" (Settings asks for a
   *    reconnect) and only checked every 12 h.
   * A subscription that can't be made (no webhook use case, the member isn't an
   * admin any more) doesn't stop polling; Settings shows why.
   */
  async maintain(ctx: AdapterContext): Promise<void> {
    const now = this.now();
    const c = ctx.credentials as Partial<LinkedInCredentials>;
    const grantEnd = grantEndsAt(c);
    if (grantEnd !== null && grantEnd <= now) throw auth("LinkedIn asks for a new sign-in every year (or when the token ends); reconnect this Page");
    if (c.refreshToken && (c.expiresAt ?? 0) - now < LI_REFRESH_AHEAD_MS) await this.tokenFor(ctx)(true);
    const state = ctx.account.state ?? {};
    if (grantEnd !== null && state.grantExpiresAt !== new Date(grantEnd).toISOString()) await ctx.updateState(() => ({ grantExpiresAt: new Date(grantEnd).toISOString() }));
    await this.keepSubscribed(ctx, now, grantEnd);
  }

  private async keepSubscribed(ctx: AdapterContext, now: number, grantEnd: number | null) {
    const cfg = linkedinWebhookConfig();
    const state = ctx.account.state ?? {};
    const c = ctx.credentials as Partial<LinkedInCredentials>;
    const set = (patch: Record<string, unknown>) => ctx.updateState(() => patch).then((s) => void (ctx.account.state = s));
    if (!cfg) {
      if (state.subscriptionStatus !== "not_configured") await set({ subscriptionStatus: "not_configured", subscriptionError: null });
      return;
    }
    if (!c.personUrn) {
      if (state.subscriptionStatus !== "error") await set({ subscriptionStatus: "error", subscriptionError: "Missive doesn't know which admin signed in; reconnect the Page" });
      return;
    }
    const expiresAt = ctx.account.webhookExpiresAt ? Date.parse(ctx.account.webhookExpiresAt) : null;
    const checkedAt = typeof state.subscriptionCheckedAt === "string" ? Date.parse(state.subscriptionCheckedAt) || 0 : 0;
    const inWindow = expiresAt !== null && expiresAt - now < LI_RENEW_BEFORE_MS;
    const due = now - checkedAt >= LI_CHECK_EVERY_MS || (inWindow && state.subscriptionStatus !== "expiring");
    if (!due) return;

    const api = this.api(ctx);
    const org = ctx.account.externalId;
    try {
      // In the renewal window: subscribe again straight away. Otherwise check it's still there first.
      let sub = inWindow ? null : await api.subscription(cfg.appId, c.personUrn, org);
      let subscribedAt = ctx.account.subscribedAt ? new Date(ctx.account.subscribedAt) : null;
      if (!sub || (sub.webhook && sub.webhook !== cfg.webhookUrl)) {
        await api.subscribe(cfg.appId, c.personUrn, org, cfg.webhookUrl);
        subscribedAt = new Date(now);
        sub = await api.subscription(cfg.appId, c.personUrn, org);
      }
      // No expiresAt in the answer (UNVERIFIED that it's always there): it lasts as long as the grant.
      const exp = expiryOf(sub?.expiresAt) ?? grantEnd;
      await ctx.setWebhookExpiry?.(subscribedAt, exp !== null ? new Date(exp) : null);
      ctx.account.webhookExpiresAt = exp !== null ? new Date(exp).toISOString() : null;
      ctx.account.subscribedAt = subscribedAt?.toISOString() ?? null;
      const expiring = exp !== null && exp - now < LI_RENEW_BEFORE_MS;
      await set({ subscriptionStatus: expiring ? "expiring" : "active", subscriptionCheckedAt: new Date(now).toISOString(), subscriptionError: null });
    } catch (e) {
      if (e instanceof LinkedInApiError && e.kind === "auth") throw e;
      if ((e as { kind?: string })?.kind === "auth") throw e;
      const message = e instanceof Error ? e.message : String(e);
      await set({ subscriptionStatus: "error", subscriptionCheckedAt: new Date(now).toISOString(), subscriptionError: message.slice(0, 200) });
    }
  }

  /**
   * The organization's recent posts' comments since the cursor (a missed
   * webhook, the backfill, or no webhook at all). Comments of the 10 newest
   * posts from the last 30 days (50 from the last 90 when backfilling), and a
   * comment's nested replies when its count changed.
   *
   * UNVERIFIED live: the order comments are listed in (the docs don't say), so
   * each post's first pages are read whole and filtered by time; and whether a
   * listed comment carries commentsSummary (without it, the replies of
   * comments from the last 7 days are read, capped per poll).
   */
  async poll(ctx: AdapterContext, since: Date): Promise<SocialItem[]> {
    const api = this.api(ctx);
    const org = ctx.account.externalId;
    const now = this.now();
    const backfill = now - since.getTime() > DAY;
    const posts = (await api.orgPosts(org, backfill ? BACKFILL_POSTS : POLL_POSTS)).filter(
      (p) => POST_URN.test(p.id) && (p.createdAt ?? p.publishedAt ?? now) >= now - (backfill ? BACKFILL_POST_AGE_MS : POLL_POST_AGE_MS),
    );
    const items = new Map<string, SocialItem>();
    const seen = new Map<string, number>();
    let fetches = 0;
    const add = (comment: LiComment, post: LiPost) => {
      const item = normalizeLiComment(org, comment, { urn: post.id, text: post.commentary });
      if (item && Date.parse(item.at) >= since.getTime() && !items.has(item.messageId)) items.set(item.messageId, item);
      return item;
    };
    for (const post of posts) {
      const top: LiComment[] = [];
      for (let page = 0, start = 0; page < (backfill ? BACKFILL_COMMENT_PAGES : POLL_COMMENT_PAGES); page++) {
        const res = await api.comments(post.id, start);
        top.push(...res.elements);
        start += res.elements.length;
        if (!res.more || !res.elements.length) break;
      }
      for (const comment of top) {
        const item = add(comment, post);
        if (!item || item.parentId) continue;
        const summary = comment.commentsSummary;
        const total = summary ? (summary.aggregatedTotalComments ?? summary.totalFirstLevelComments ?? 0) : undefined;
        const key = `${ctx.account.id}:${item.messageId}`;
        const worth = total === undefined ? now - Date.parse(item.at) < 7 * DAY : total > 0 && this.replyCounts.get(key) !== total;
        if (!worth || fetches >= REPLY_FETCHES) continue;
        fetches++;
        const replies = await api.comments(item.messageId);
        for (const r of replies.elements) add({ ...r, parentComment: r.parentComment ?? item.messageId, object: r.object ?? post.id }, post);
        if (total !== undefined) seen.set(key, total);
      }
    }
    if (this.replyCounts.size > 5000) this.replyCounts.clear();
    for (const [key, n] of seen) this.replyCounts.set(key, n);
    return [...items.values()];
  }
}
