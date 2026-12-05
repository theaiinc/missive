import type { GraphComment, GraphPost } from "./meta-api";
import type { SocialAttachment, SocialChange, SocialItem } from "./social-types";

/**
 * Facebook Page comments → SocialItem, from the `feed` webhook (page object,
 * changes[].field = "feed", value.item = "comment") and from the Graph API
 * (backfill and reconciliation read the same comments).
 *
 * Threading: one thread per top-level comment. A top-level comment's parent
 * is the post itself (webhook parent_id === post_id); a reply's parent is the
 * top-level comment (Facebook nests one level, flattening deeper replies onto it).
 *
 * Only the fields used are read; anything unexpected is skipped, never thrown,
 * so one odd change doesn't hold up the rest of a delivery.
 */

export type FeedValue = {
  item?: string;
  verb?: string;
  post_id?: string;
  comment_id?: string;
  parent_id?: string;
  from?: { id?: string; name?: string };
  message?: string;
  created_time?: number | string;
  photo?: string;
  video?: string;
  post?: { permalink_url?: string; status_type?: string };
  is_hidden?: boolean;
};

const ID = /^[\w.:-]{1,120}$/;
const str = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v) : undefined);
/** A Meta time (seconds, milliseconds, digits or an ISO string) as ISO; now when missing. */
export const iso = (t: number | string | undefined): string => {
  if (typeof t === "number") return new Date(t * (t < 1e12 ? 1000 : 1)).toISOString();
  if (typeof t === "string" && /^\d+$/.test(t)) return iso(Number(t));
  const parsed = t ? Date.parse(t) : NaN;
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString();
};

/** A webhook feed change on Page `pageId`, as a SocialChange (null: not a comment, or not usable). */
export function normalizeFeedChange(pageId: string, change: unknown): SocialChange | null {
  if (!change || typeof change !== "object") return null;
  const { field, value } = change as { field?: unknown; value?: FeedValue };
  if (field !== "feed" || !value || typeof value !== "object" || value.item !== "comment") return null;
  const commentId = str(value.comment_id);
  const postId = str(value.post_id);
  if (!commentId || !ID.test(commentId) || !postId || !ID.test(postId)) return null;

  if (value.verb === "remove") return { type: "remove", platform: "facebook", accountExternalId: pageId, messageId: commentId };
  if (value.verb === "hide" || value.verb === "unhide") {
    return { type: "hidden", platform: "facebook", accountExternalId: pageId, messageId: commentId, hidden: value.verb === "hide" };
  }
  if (value.verb !== "add" && value.verb !== "edited") return null;

  const parent = str(value.parent_id);
  const isReply = !!parent && parent !== postId && ID.test(parent);
  const authorId = str(value.from?.id);
  if (!authorId) return null;
  const attachments: SocialAttachment[] = [];
  if (typeof value.photo === "string" && /^https:\/\//.test(value.photo)) attachments.push({ type: "image", url: value.photo });
  if (typeof value.video === "string" && /^https:\/\//.test(value.video)) attachments.push({ type: "video", url: value.video });
  return {
    type: "upsert",
    item: {
      platform: "facebook",
      kind: "comment",
      accountExternalId: pageId,
      threadKey: isReply ? parent! : commentId,
      messageId: commentId,
      parentId: isReply ? parent : undefined,
      postId,
      postUrl: typeof value.post?.permalink_url === "string" ? value.post.permalink_url : undefined,
      authorId,
      authorName: value.from?.name,
      fromAccount: authorId === pageId,
      text: typeof value.message === "string" ? value.message : "",
      at: iso(value.created_time),
      attachments,
    },
  };
}

/** One comment read from the Graph API (backfill, reconciliation, or after a webhook named it). */
export function normalizeGraphComment(pageId: string, post: Pick<GraphPost, "id" | "permalink_url" | "message">, c: GraphComment): SocialItem | null {
  if (!c?.id || !ID.test(c.id) || !c.from?.id) return null;
  const parent = c.parent?.id;
  const isReply = !!parent && parent !== post.id;
  const attachments: SocialAttachment[] = [];
  const src = c.attachment?.media?.image?.src;
  if (src && /^https:\/\//.test(src)) attachments.push({ type: c.attachment?.type?.includes("video") ? "video" : "image", url: src });
  else if (c.attachment?.type === "sticker" && c.attachment.url) attachments.push({ type: "sticker", url: c.attachment.url });
  return {
    platform: "facebook",
    kind: "comment",
    accountExternalId: pageId,
    threadKey: isReply ? parent! : c.id,
    messageId: c.id,
    parentId: isReply ? parent : undefined,
    postId: post.id,
    postUrl: post.permalink_url,
    postExcerpt: excerpt(post.message),
    authorId: c.from.id,
    authorName: c.from.name,
    fromAccount: c.from.id === pageId,
    text: c.message ?? "",
    at: iso(c.created_time),
    permalink: c.permalink_url,
    attachments,
    canReplyPrivately: c.can_reply_privately,
  };
}

/** The first line of a post, short enough for the inbox's post header. */
export function excerpt(text: string | undefined, max = 140): string | undefined {
  const line = text?.split(/\r?\n/).find((l) => l.trim())?.trim();
  if (!line) return undefined;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
