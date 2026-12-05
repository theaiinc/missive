import type { GraphMessage } from "./meta-api";
import { iso } from "./meta-normalize";
import type { SocialAttachment, SocialChange, SocialItem } from "./social-types";

/**
 * Messenger (Facebook Page DMs) → SocialChange, from the Page webhook's
 * `entry[].messaging[]` events and from the Conversations API (backfill and
 * reconciliation).
 *
 * Threading: one DM thread per person per Page, keyed "<page id>:<PSID>"
 * (the PSID is the person's id for this Page only). The message key is the
 * `mid`, so a webhook redelivery, its reconciliation copy and our own echo all
 * land on one message.
 *
 * Events handled (developers.facebook.com/docs/messenger-platform/webhooks):
 * - `message` from the person: inbound. With `is_echo` (sender = the Page):
 *   something the Page sent, from Missive (app_id = ours, matched to the
 *   outbox by mid or by our `metadata`) or from Meta Business Suite / another
 *   tool (filed as outbound with no sender in the team).
 * - `postback` (they tapped a button): inbound, the button's title as text.
 *   It counts as the person writing, so it opens the 24 h window.
 * - `read` (message_reads): they've seen what the Page sent up to `watermark`.
 * Ignored: deliveries, reactions, referrals, optins, handover/standby events.
 *
 * Doc gaps (UNVERIFIED against live traffic):
 * - A postback's `mid` is documented for newer Graph versions only; without
 *   one, the key is built from the PSID and timestamp so redeliveries still dedupe.
 * - The echo of a private reply may name the comment rather than a PSID as its
 *   recipient; such an echo can't be threaded and is skipped (the send itself
 *   already filed it, from the Send API's recipient_id).
 * - Attachment URLs expire (exact lifetime not documented): they're copied on ingest.
 */

type MessagingEvent = {
  sender?: { id?: string | number };
  recipient?: { id?: string | number; comment_id?: string };
  timestamp?: number;
  message?: {
    mid?: string;
    text?: string;
    is_echo?: boolean;
    app_id?: string | number;
    metadata?: string;
    is_deleted?: boolean;
    sticker_id?: number | string;
    reply_to?: { mid?: string };
    attachments?: { type?: string; payload?: { url?: string; sticker_id?: number | string; title?: string } | null }[];
  };
  postback?: { mid?: string; title?: string; payload?: string };
  read?: { watermark?: number };
};

const PSID = /^\d{1,40}$/;
/** Message ids are "m_" plus base64-ish text (older ones "mid.$..."). */
const MID = /^[\w.:$+/=-]{1,400}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const idOf = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v) : undefined);

/** A DM thread's key: one per person per Page. */
export const dmThreadKey = (pageId: string, psid: string) => `${pageId}:${psid}`;

/** The person's PSID from a DM thread key (null if it isn't one). */
export function psidOf(threadKey: string): string | null {
  const psid = threadKey.split(":")[1];
  return psid && PSID.test(psid) ? psid : null;
}

function attachmentsOf(list: NonNullable<MessagingEvent["message"]>["attachments"], stickerId: unknown): SocialAttachment[] {
  const out: SocialAttachment[] = [];
  for (const a of Array.isArray(list) ? list : []) {
    const url = a?.payload?.url;
    if (typeof url !== "string" || !/^https:\/\//.test(url)) continue;
    switch (a.type) {
      case "image":
        out.push({ type: stickerId !== undefined || a.payload?.sticker_id !== undefined ? "sticker" : "image", url });
        break;
      case "video":
        out.push({ type: "video", url });
        break;
      case "audio":
      case "file":
        out.push({ type: "file", url });
        break;
      default:
        // reel, ig_reel, fallback (a shared link), template...: kept as a link, not downloaded.
        out.push({ type: "link", url });
    }
  }
  return out;
}

/** The DM platforms that share Messenger's event shape: Messenger itself, and Instagram (the Messenger Platform for Instagram). */
export type DmPlatform = "messenger" | "instagram";

/**
 * One `messaging[]` event on Page `pageId`, as a SocialChange (null: not
 * something the inbox files). With platform "instagram", `pageId` is the IG
 * user id (the webhook entry's id) and the person ids are IGSIDs; the shape
 * is otherwise the same (instagram-normalize.ts has the differences).
 */
export function normalizeMessagingEvent(pageId: string, event: unknown, platform: DmPlatform = "messenger"): SocialChange | null {
  if (!event || typeof event !== "object") return null;
  const e = event as MessagingEvent;
  const sender = idOf(e.sender?.id);
  const recipient = idOf(e.recipient?.id);
  const at = iso(typeof e.timestamp === "number" ? e.timestamp : undefined);

  if (e.read && sender && sender !== pageId && PSID.test(sender)) {
    const watermark = typeof e.read.watermark === "number" ? e.read.watermark : e.timestamp;
    return { type: "read", platform, accountExternalId: pageId, threadKey: dmThreadKey(pageId, sender), at: iso(watermark) };
  }

  if (e.message) {
    const m = e.message;
    if (typeof m.mid !== "string" || !MID.test(m.mid) || m.is_deleted) return null;
    const echo = m.is_echo === true;
    // An echo goes from the Page to the person; anything else from the person to the Page.
    const person = echo ? recipient : sender;
    if (!person || !PSID.test(person) || person === pageId) return null;
    if (!echo && sender === pageId) return null;
    const attachments = attachmentsOf(m.attachments, m.sticker_id);
    const text = typeof m.text === "string" ? m.text : "";
    if (!text && !attachments.length) return null;
    const replyTo = m.reply_to?.mid;
    return {
      type: "upsert",
      item: {
        platform,
        kind: "dm",
        accountExternalId: pageId,
        threadKey: dmThreadKey(pageId, person),
        messageId: m.mid,
        parentId: typeof replyTo === "string" && MID.test(replyTo) ? replyTo : undefined,
        authorId: echo ? pageId : person,
        fromAccount: echo,
        text,
        at,
        attachments,
        appId: echo ? idOf(m.app_id) : undefined,
        counterpartId: echo ? person : undefined,
        echoRef: echo && typeof m.metadata === "string" && UUID.test(m.metadata) ? m.metadata : undefined,
      },
    };
  }

  if (e.postback && sender && sender !== pageId && PSID.test(sender)) {
    const p = e.postback;
    const mid = typeof p.mid === "string" && MID.test(p.mid) ? p.mid : `pb_${sender}_${e.timestamp ?? 0}`;
    const text = (p.title || p.payload || "").toString().slice(0, 1000);
    return {
      type: "upsert",
      item: {
        platform,
        kind: "dm",
        accountExternalId: pageId,
        threadKey: dmThreadKey(pageId, sender),
        messageId: mid,
        authorId: sender,
        fromAccount: false,
        text: text ? `[${text}]` : "[Button]",
        at,
        attachments: [],
      },
    };
  }
  return null;
}

/**
 * One message read from the Conversations API (backfill, reconciliation).
 * `psid` is the conversation's other participant. Message ids are assumed to
 * be the same `m_...` mids the webhook sends (UNVERIFIED live; if they
 * differed, reconciliation would file each message twice).
 */
export function normalizeGraphMessage(pageId: string, psid: string, m: GraphMessage, platform: DmPlatform = "messenger"): SocialItem | null {
  if (!m?.id || !MID.test(m.id) || !PSID.test(psid) || !m.from?.id) return null;
  const fromAccount = m.from.id === pageId;
  const attachments: SocialAttachment[] = [];
  for (const a of m.attachments?.data ?? []) {
    const image = a.image_data?.url;
    const video = a.video_data?.url;
    const file = a.file_url;
    if (image && /^https:\/\//.test(image)) attachments.push({ type: "image", url: image });
    else if (video && /^https:\/\//.test(video)) attachments.push({ type: "video", url: video });
    else if (file && /^https:\/\//.test(file)) attachments.push({ type: "file", url: file });
  }
  const text = m.message ?? "";
  if (!text && !attachments.length) return null;
  return {
    platform,
    kind: "dm",
    accountExternalId: pageId,
    threadKey: dmThreadKey(pageId, psid),
    messageId: m.id,
    authorId: m.from.id,
    authorName: fromAccount ? undefined : (m.from.name ?? (m.from.username ? `@${m.from.username}` : undefined)),
    fromAccount,
    text,
    at: iso(m.created_time),
    attachments,
    counterpartId: fromAccount ? psid : undefined,
  };
}
