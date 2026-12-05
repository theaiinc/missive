import type { GraphMessage, IgComment, IgMedia } from "./meta-api";
import { excerpt, iso } from "./meta-normalize";
import { normalizeGraphMessage, normalizeMessagingEvent } from "./messenger-normalize";
import type { SocialChange, SocialItem } from "./social-types";

/**
 * Instagram (an IG professional account linked to a Facebook Page, through
 * the Instagram API with Facebook Login) → SocialChange, from the
 * `instagram` webhook object and from the Graph API (backfill and
 * reconciliation).
 *
 * One social account per IG account, platform "instagram", external id = the
 * IG user id (what webhook entries carry as entry[].id). It holds both kinds:
 *
 * - Comments (`changes[].field = "comments"`): one thread per top-level
 *   comment, like Facebook. A reply's `parent_id` is the top-level comment
 *   (IG nests one level). The message key is the comment id.
 * - DMs (`messaging[]`, the Messenger Platform for Instagram): one thread per
 *   person, keyed "<IG user id>:<IGSID>", message key the `mid`. Same shape
 *   as Messenger (messenger-normalize.ts), so the same code reads it.
 *   Echoes come inside `messages` with is_echo (there is no message_echoes
 *   field for Instagram); sender = the IG account.
 *
 * Doc gaps (UNVERIFIED against live traffic, see social-api-reference.md §3):
 * - The comments webhook value names the comment `id` in the reference
 *   examples and `comment_id` on the examples page: both are read.
 * - The comments webhook has no verb: edits, hides and deletes aren't sent
 *   (they show up only through our own actions and the reconciliation poll).
 * - Whether the account's own replies come back as comments webhooks (the
 *   echo of a reply) isn't documented; if they do, they dedupe on the id.
 * - An unsent DM arrives as a message with is_deleted (Messenger drops these;
 *   here the message is marked deleted, as for a deleted comment).
 */

const ID = /^\d{1,40}$/;
const str = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v) : undefined);
const handle = (username: unknown) => (typeof username === "string" && username ? `@${username}` : undefined);

type IgCommentValue = {
  id?: string;
  comment_id?: string;
  text?: string;
  from?: { id?: string; username?: string; self_ig_scoped_id?: string };
  media?: { id?: string; media_product_type?: string };
  parent_id?: string;
  timestamp?: string | number;
  created_time?: string | number;
};

/** A webhook `comments` (or `live_comments`) change on IG account `igUserId`, as a SocialChange. */
export function normalizeIgCommentChange(igUserId: string, change: unknown, entryTime?: number): SocialChange | null {
  if (!change || typeof change !== "object") return null;
  const { field, value } = change as { field?: unknown; value?: IgCommentValue };
  if ((field !== "comments" && field !== "live_comments") || !value || typeof value !== "object") return null;
  const commentId = str(value.id) ?? str(value.comment_id);
  const mediaId = str(value.media?.id);
  const authorId = str(value.from?.id);
  if (!commentId || !ID.test(commentId) || !mediaId || !ID.test(mediaId) || !authorId || !ID.test(authorId)) return null;
  const parent = str(value.parent_id);
  const isReply = !!parent && ID.test(parent) && parent !== commentId;
  return {
    type: "upsert",
    item: {
      platform: "instagram",
      kind: "comment",
      accountExternalId: igUserId,
      threadKey: isReply ? parent! : commentId,
      messageId: commentId,
      parentId: isReply ? parent : undefined,
      postId: mediaId,
      authorId,
      authorName: handle(value.from?.username),
      fromAccount: authorId === igUserId,
      text: typeof value.text === "string" ? value.text : "",
      // The value carries no time of its own in the documented examples: the entry's time stands in.
      at: iso(value.timestamp ?? value.created_time ?? entryTime),
      attachments: [],
    },
  };
}

/** One IG comment read from the Graph API (or one of its nested replies, with `parentId` set). */
export function normalizeIgGraphComment(igUserId: string, media: Pick<IgMedia, "id" | "permalink" | "caption">, c: IgComment, parentId?: string): SocialItem | null {
  if (!c?.id || !ID.test(c.id)) return null;
  const authorId = c.from?.id;
  // Since 2024, from/username on some comments needs instagram_manage_comments; with neither, the author is unknown.
  if (!authorId || !ID.test(authorId)) return null;
  const parent = parentId ?? c.parent_id;
  const isReply = !!parent && ID.test(parent) && parent !== c.id;
  return {
    platform: "instagram",
    kind: "comment",
    accountExternalId: igUserId,
    threadKey: isReply ? parent! : c.id,
    messageId: c.id,
    parentId: isReply ? parent : undefined,
    postId: media.id,
    postUrl: media.permalink,
    postExcerpt: excerpt(media.caption),
    authorId,
    authorName: handle(c.from?.username ?? c.username),
    fromAccount: authorId === igUserId,
    text: c.text ?? "",
    at: iso(c.timestamp),
    attachments: [],
  };
}

/** A media item's comments and their nested replies, flattened, newer than `since`. */
export function flattenIgComments(igUserId: string, media: IgMedia, comments: IgComment[], since: Date): SocialItem[] {
  const out: SocialItem[] = [];
  const keep = (item: SocialItem | null) => {
    if (item && Date.parse(item.at) >= since.getTime()) out.push(item);
  };
  for (const c of comments) {
    keep(normalizeIgGraphComment(igUserId, media, c));
    for (const r of c.replies?.data ?? []) keep(normalizeIgGraphComment(igUserId, media, r, c.id));
  }
  return out;
}

/** One `messaging[]` event on IG account `igUserId` (a DM, its echo, a read, an unsend). */
export function normalizeIgMessagingEvent(igUserId: string, event: unknown): SocialChange | null {
  const e = event as { message?: { mid?: unknown; is_deleted?: unknown } } | null;
  if (e?.message?.is_deleted === true && typeof e.message.mid === "string" && e.message.mid) {
    return { type: "remove", platform: "instagram", accountExternalId: igUserId, messageId: e.message.mid };
  }
  return normalizeMessagingEvent(igUserId, event, "instagram");
}

/** One IG DM read from the Conversations API (platform=instagram). */
export function normalizeIgGraphMessage(igUserId: string, igsid: string, m: GraphMessage): SocialItem | null {
  return normalizeGraphMessage(igUserId, igsid, m, "instagram");
}
