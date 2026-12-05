import { MetaApi, type GraphPost } from "./meta-api";
import { normalizeGraphComment } from "./meta-normalize";
import { dmThreadKey } from "./messenger-normalize";
import type { AdapterContext, PerformResult, PlatformAdapter, ThreadInfo } from "./platform";
import type { OutboxRow } from "./social-outbox";
import type { SocialItem } from "./social-types";

/** A connected Facebook Page's stored credentials. */
export type FacebookCredentials = { pageId: string; pageAccessToken: string };

/** Posts looked at per reconciliation, and comments read per post. */
const RECONCILE_POSTS = 25;
const COMMENTS_PER_POST = 300;

/**
 * Facebook Page comments (Phase 1): reply as the Page, comment on the Page's
 * own posts, hide/unhide, delete, like. New comments arrive by the `feed`
 * webhook; poll() is the 15-minute reconciliation (and the 14-day backfill on
 * connect), reading recently active posts' comments since the cursor.
 */
export class FacebookAdapter implements PlatformAdapter {
  readonly platform = "facebook" as const;
  /** private_reply needs Messenger on the same Page (SocialService.actionsFor hides it otherwise). */
  readonly actions = ["reply", "comment", "private_reply", "hide", "delete", "like"] as const;
  readonly pollEveryMs = 15 * 60_000;

  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  api(ctx: AdapterContext): MetaApi {
    const c = ctx.credentials as FacebookCredentials;
    if (!c?.pageAccessToken) throw Object.assign(new Error("This Page has no access token; reconnect it"), { kind: "auth" });
    return new MetaApi(c.pageAccessToken, "facebook", this.fetchImpl);
  }

  async perform(ctx: AdapterContext, row: OutboxRow, thread?: ThreadInfo): Promise<PerformResult> {
    const api = this.api(ctx);
    const p = row.payload;
    switch (row.kind) {
      case "reply":
      case "comment": {
        // A reply goes on the thread's top-level comment (targetId); a comment on a post (targetId = post id).
        const id = await api.addComment(p.targetId, p.text ?? "", p.imageUrl);
        return { platformId: id };
      }
      case "hide":
        await api.setHidden(p.targetId, p.hidden !== false);
        return {};
      case "delete":
        await api.remove(p.targetId);
        return {};
      case "like":
        await api.like(p.targetId);
        return {};
      case "private_reply": {
        // One Messenger message to the commenter, through the Send API with the comment as recipient
        // (developers.facebook.com/docs/messenger-platform/discovery/private-replies). Text only.
        // The rules (one per comment, 7 days) were checked when it was queued; Meta enforces them too (2534025).
        const pageId = ctx.account.externalId;
        const sent = await new MetaApi((ctx.credentials as FacebookCredentials).pageAccessToken, "messenger", this.fetchImpl).sendMessage(pageId, {
          recipient: { comment_id: p.targetId },
          message: { text: p.text ?? "", metadata: row.id },
        });
        // The answer names the person (recipient_id, their PSID; confirmed for Instagram, UNVERIFIED for
        // Facebook): the message opens (or joins) their Messenger thread with the Page.
        const psid = sent.recipient_id && /^\d{1,40}$/.test(sent.recipient_id) ? sent.recipient_id : undefined;
        return {
          platformId: sent.message_id,
          filed: psid
            ? {
                platform: "messenger",
                kind: "dm",
                accountExternalId: pageId,
                threadKey: dmThreadKey(pageId, psid),
                messageId: sent.message_id,
                authorId: pageId,
                authorName: ctx.account.displayName,
                fromAccount: true,
                text: p.text ?? "",
                at: new Date().toISOString(),
                attachments: [],
                counterpartId: psid,
                counterpartName: thread?.authorName ?? undefined,
              }
            : undefined,
        };
      }
      default:
        throw Object.assign(new Error(`Facebook comments can't do "${row.kind}"`), { kind: "invalid" });
    }
  }

  async poll(ctx: AdapterContext, since: Date): Promise<SocialItem[]> {
    const api = this.api(ctx);
    const pageId = ctx.account.externalId;
    const sinceSec = Math.floor(since.getTime() / 1000);
    // The newest posts (where nearly all comments land); their comments since the cursor.
    // Comments on older posts still arrive by webhook; this only catches missed deliveries.
    const posts: GraphPost[] = await api.recentPosts(pageId, undefined, RECONCILE_POSTS);
    const items: SocialItem[] = [];
    for (const post of posts) {
      for (const c of await api.postComments(post.id, sinceSec, COMMENTS_PER_POST)) {
        const item = normalizeGraphComment(pageId, post, c);
        if (item) items.push(item);
      }
    }
    return items;
  }
}
