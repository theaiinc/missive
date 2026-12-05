import type { FacebookCredentials } from "./facebook.adapter";
import { flattenIgComments, normalizeIgGraphMessage } from "./instagram-normalize";
import { MetaApi, type SendMessageBody } from "./meta-api";
import { dmThreadKey, psidOf } from "./messenger-normalize";
import { sendTypeFor } from "./messenger-window";
import { outcomeOf, SocialRuleError, type AdapterContext, type PerformResult, type PlatformAdapter, type ThreadInfo } from "./platform";
import type { OutboxRow } from "./social-outbox";
import type { SocialItem } from "./social-types";

/**
 * A connected Instagram account's credentials: the linked Page's (one
 * connector for the Page and its IG account), since the Instagram API with
 * Facebook Login acts with the Page token and sends DMs through the Page.
 */
export type InstagramCredentials = FacebookCredentials;

/** Media looked at per reconciliation, comments read per media, conversations per reconciliation. */
const RECONCILE_MEDIA = 25;
const COMMENTS_PER_MEDIA = 300;
const RECONCILE_CONVERSATIONS = 25;
/** The Send API for Instagram takes at most 1000 bytes of UTF-8 text per message. */
export const IG_DM_MAX_BYTES = 1000;
/** Instagram's comment length limit (2,200 characters; from the app, UNVERIFIED for the API). */
export const IG_COMMENT_MAX_CHARS = 2200;

const IGSID = /^\d{1,40}$/;

/** Refuses text Instagram would refuse anyway (checked when queued and again when sent). */
export function checkIgText(kind: "dm" | "private_reply" | "reply", text: string | undefined): void {
  if (!text) return;
  if (kind === "reply") {
    if ([...text].length > IG_COMMENT_MAX_CHARS) throw new SocialRuleError(`Instagram comments are at most ${IG_COMMENT_MAX_CHARS} characters.`);
  } else if (Buffer.byteLength(text, "utf8") > IG_DM_MAX_BYTES) {
    throw new SocialRuleError(`Instagram messages are at most ${IG_DM_MAX_BYTES} bytes (about ${IG_DM_MAX_BYTES / 2} accented or ${IG_DM_MAX_BYTES} plain characters). Shorten it or send it in parts.`);
  }
}

/**
 * Instagram (Phase 3): an IG professional account linked to a Facebook Page,
 * through the Instagram API with Facebook Login. One account (platform
 * "instagram", external id = IG user id) for both its comments and its DMs.
 *
 * - Comments: reply (POST /{comment-id}/replies), hide/unhide
 *   (POST /{comment-id} hide=true|false), delete (DELETE /{comment-id}).
 *   No like: the API can't like IG comments. No comment on our own media yet.
 * - DMs: the Messenger-style Send API on the linked Page (POST /{page-id}/messages),
 *   with Messenger's 24 h window and the HUMAN_AGENT tag up to 7 days
 *   (the Human Agent feature covers Instagram too, after App Review).
 * - Private reply: one DM to a commenter (recipient.comment_id), within 7 days.
 *
 * Every call is tracked in Argus as "instagram". poll() is the 15-minute
 * reconciliation and the 14-day backfill: recent media → their comments since
 * the cursor, and recently active IG conversations.
 */
export class InstagramAdapter implements PlatformAdapter {
  readonly platform = "instagram" as const;
  /** The actions on comment threads and DM threads together (SocialService.actionsFor narrows them per thread). */
  readonly actions = ["reply", "private_reply", "hide", "delete", "dm"] as const;
  readonly pollEveryMs = 15 * 60_000;

  constructor(
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  api(ctx: AdapterContext): MetaApi {
    const c = ctx.credentials as InstagramCredentials;
    if (!c?.pageAccessToken) throw Object.assign(new Error("This Instagram account's Page has no access token; reconnect it"), { kind: "auth" });
    return new MetaApi(c.pageAccessToken, "instagram", this.fetchImpl);
  }

  /** The Page the IG account is linked to (where its DMs are sent from). */
  private pageId(ctx: AdapterContext): string {
    const pageId = (ctx.credentials as InstagramCredentials)?.pageId;
    if (!pageId || !/^\d{1,40}$/.test(pageId)) throw Object.assign(new Error("This Instagram account has no linked Page; reconnect it"), { kind: "auth" });
    return pageId;
  }

  async perform(ctx: AdapterContext, row: OutboxRow, thread: ThreadInfo): Promise<PerformResult> {
    const api = this.api(ctx);
    const p = row.payload;
    const igUserId = ctx.account.externalId;
    switch (row.kind) {
      case "reply": {
        // Text only: IG comment replies can't carry media.
        if (!p.text) throw Object.assign(new Error("Instagram comment replies are text only"), { kind: "invalid" });
        checkIgText("reply", p.text);
        return { platformId: await api.igReply(p.targetId, p.text) };
      }
      case "hide":
        await api.igSetHidden(p.targetId, p.hidden !== false);
        return {};
      case "delete":
        await api.remove(p.targetId);
        return {};
      case "dm": {
        const igsid = psidOf(thread.threadKey) ?? p.recipientId ?? thread.authorExternalId;
        if (!igsid || !IGSID.test(igsid)) throw Object.assign(new Error("No one to send this to"), { kind: "invalid" });
        // Throws SocialRuleError once the 7 days are over (blocked, not retried).
        const type = sendTypeFor(thread.lastInboundAt, this.now());
        checkIgText("dm", p.text);
        // No `metadata` here (unlike Messenger): the IG send doc doesn't list it, and an unknown field
        // could fail the send. Echoes are matched to their sender by mid instead (SocialService.senderOf / afterSent).
        const send = (message: SendMessageBody["message"]) => api.sendMessage(this.pageId(ctx), { recipient: { id: igsid }, ...type, message });
        let last: string | undefined;
        // Text or one attachment per message: an image and words go as two messages, image first.
        if (p.imageUrl) last = (await send({ attachment: { type: "image", payload: { url: p.imageUrl } } })).message_id;
        if (p.text) last = (await send({ text: p.text })).message_id;
        if (!last) throw Object.assign(new Error("Nothing to send"), { kind: "invalid" });
        return { platformId: last };
      }
      case "private_reply": {
        // developers.facebook.com/docs/messenger-platform/instagram/features/private-replies:
        // POST /{page-id}/messages with recipient.comment_id. One per comment, within 7 days (checked when
        // queued; Meta enforces it too). The answer's recipient_id is the commenter's IGSID (documented for IG),
        // so the message opens (or joins) their DM thread on this same account.
        checkIgText("private_reply", p.text);
        const sent = await api.sendMessage(this.pageId(ctx), { recipient: { comment_id: p.targetId }, message: { text: p.text ?? "" } });
        const igsid = sent.recipient_id && IGSID.test(sent.recipient_id) ? sent.recipient_id : undefined;
        return {
          platformId: sent.message_id,
          filed: igsid
            ? {
                platform: "instagram",
                kind: "dm",
                accountExternalId: igUserId,
                threadKey: dmThreadKey(igUserId, igsid),
                messageId: sent.message_id,
                authorId: igUserId,
                authorName: ctx.account.displayName,
                fromAccount: true,
                text: p.text ?? "",
                at: new Date(this.now()).toISOString(),
                attachments: [],
                counterpartId: igsid,
                counterpartName: thread?.authorName ?? undefined,
              }
            : undefined,
        };
      }
      default:
        throw Object.assign(new Error(`Instagram can't do "${row.kind}"`), { kind: "invalid" });
    }
  }

  async poll(ctx: AdapterContext, since: Date): Promise<SocialItem[]> {
    const api = this.api(ctx);
    const igUserId = ctx.account.externalId;
    const items: SocialItem[] = [];
    // Comments and DMs are read separately: a declined instagram_manage_messages (or a missing
    // Instagram Messaging product) mustn't stop comment reconciliation, and the other way round.
    // A token Meta refuses (auth) still fails the whole poll, so the account asks for a reconnect;
    // so does both halves failing (the cursor must not move past what neither read).
    const failures: unknown[] = [];
    const part = async (read: () => Promise<void>) => {
      try {
        await read();
      } catch (e) {
        if (outcomeOf(e).kind === "auth") throw e;
        failures.push(e);
      }
    };
    await part(async () => {
      // The newest media (where nearly all comments land); their comments since the cursor. The comments edge
      // has no `since`, so the cutoff is applied here; media with no comments are skipped without a call.
      for (const media of await api.igMedia(igUserId, RECONCILE_MEDIA)) {
        if (media.comments_count === 0) continue;
        items.push(...flattenIgComments(igUserId, media, await api.igComments(media.id, COMMENTS_PER_MEDIA), since));
      }
    });
    await part(async () => {
      for (const conversation of await api.conversations(this.pageId(ctx), RECONCILE_CONVERSATIONS, "instagram")) {
        // Most recently active first: once one is older than the cursor, so are the rest.
        if (conversation.updated_time && Date.parse(conversation.updated_time) < since.getTime()) break;
        // The participant that isn't the IG account (UNVERIFIED live: that the account appears by its IG user id here).
        const igsid = conversation.participants?.data?.find((p) => p.id !== igUserId)?.id;
        if (!igsid || !IGSID.test(igsid)) continue;
        for (const m of await api.conversationMessages(conversation.id)) {
          if (m.created_time && Date.parse(m.created_time) < since.getTime()) continue;
          const item = normalizeIgGraphMessage(igUserId, igsid, m);
          if (item) items.push(item);
        }
      }
    });
    if (failures.length === 2) throw failures[0];
    return items;
  }
}
