import { excerpt } from "./meta-normalize";
import { parseTikTokJson, TT_ID, ttTime, type TtComment, type TtVideo } from "./tiktok-api";
import type { SocialChange, SocialItem } from "./social-types";

/**
 * TikTok business account comments → SocialItem (Phase 6).
 *
 * One thread per top-level comment: threadKey = the top-level comment's id; a
 * reply's parent_comment_id names it. messageId = the comment's own id, which
 * is also what our replies return, so a reply's echo (webhook or poll) lands
 * on the same row. The account's video is the "post".
 *
 * Assumption (UNVERIFIED live): TikTok threads replies one level deep under
 * the top-level comment, so a reply's parent_comment_id is always top-level.
 */

/** A video's web link: its share_url, or built from the account's handle. */
export function videoUrl(videoId: string, video?: Pick<TtVideo, "share_url">, username?: string | null): string | undefined {
  if (video?.share_url && /^https:\/\//.test(video.share_url)) return video.share_url;
  return username ? `https://www.tiktok.com/@${encodeURIComponent(username)}/video/${videoId}` : undefined;
}

/** One listed comment as an item; null without an id or a time. */
export function normalizeTtComment(businessId: string, c: TtComment, video?: { id?: string; url?: string; caption?: string }): SocialItem | null {
  const id = String(c.comment_id ?? "");
  const at = ttTime(c.create_time);
  if (!TT_ID.test(id) || !Number.isFinite(at)) return null;
  const parent = c.parent_comment_id && TT_ID.test(String(c.parent_comment_id)) && String(c.parent_comment_id) !== id ? String(c.parent_comment_id) : undefined;
  const videoId = c.video_id ? String(c.video_id) : video?.id;
  return {
    platform: "tiktok",
    kind: "comment",
    accountExternalId: businessId,
    threadKey: parent ?? id,
    messageId: id,
    parentId: parent,
    postId: videoId,
    postUrl: video?.url,
    postExcerpt: video?.caption ? excerpt(video.caption) : undefined,
    authorId: c.unique_identifier || c.user_id || "unknown",
    authorName: c.display_name || (c.username ? `@${c.username}` : undefined),
    // The account's own comments are ours (sent from Missive, or from the TikTok app).
    fromAccount: c.owner === true,
    text: c.text ?? "",
    at: new Date(at).toISOString(),
    attachments: c.image_url && /^https:\/\//.test(c.image_url) ? [{ type: "image", url: c.image_url }] : [],
  };
}

/** What a comment.update event's `content` says (ids as strings). */
export type TtWebhookContent = {
  comment_id: string;
  video_id: string;
  parent_comment_id?: string;
  /** "comment" or "reply". */
  comment_type?: string;
  /** insert, delete, set_to_hidden, set_to_friends_only, set_to_public. */
  comment_action: string;
  unique_identifier?: string;
  /** Epoch ms. */
  timestamp?: number;
  text?: string;
};

export type TtWebhookEvent = {
  event: string;
  /** The business account (business_id). */
  userOpenId: string;
  createTime?: number;
  /** comment.update's content; null for other events. */
  content: TtWebhookContent | null;
};

export class TikTokEventError extends Error {}

export const COMMENT_ACTIONS = new Set(["insert", "delete", "set_to_hidden", "set_to_friends_only", "set_to_public"]);

/**
 * A TikTok webhook body, validated (or throws TikTokEventError). `content` is
 * a JSON string whose ids are numbers above 2^53: parsed with the ids kept as
 * strings. An object `content` is accepted only when its ids are strings or
 * safe integers (a body parser has already rounded bigger numbers).
 */
export function parseTikTokEvent(body: unknown): TtWebhookEvent {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new TikTokEventError("Expected a JSON object");
  const b = body as { event?: unknown; user_openid?: unknown; create_time?: unknown; content?: unknown };
  if (typeof b.event !== "string" || !/^[\w.]{1,64}$/.test(b.event)) throw new TikTokEventError("Bad event");
  if (typeof b.user_openid !== "string" || !/^[\w.:+=/-]{1,128}$/.test(b.user_openid)) throw new TikTokEventError("Bad user_openid");
  const createTime = typeof b.create_time === "number" && Number.isFinite(b.create_time) ? b.create_time : undefined;
  if (b.event !== "comment.update") return { event: b.event, userOpenId: b.user_openid, createTime, content: null };
  let raw: Record<string, unknown>;
  if (typeof b.content === "string") {
    try {
      raw = parseTikTokJson(b.content);
    } catch {
      throw new TikTokEventError("Bad content");
    }
  } else if (b.content && typeof b.content === "object" && !Array.isArray(b.content)) raw = b.content as Record<string, unknown>;
  else throw new TikTokEventError("Bad content");
  if (!raw || typeof raw !== "object") throw new TikTokEventError("Bad content");
  const id = (v: unknown) => (typeof v === "string" && TT_ID.test(v) ? v : typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? String(v) : null);
  const commentId = id(raw.comment_id);
  const videoId = id(raw.video_id);
  if (!commentId || !videoId) throw new TikTokEventError("Bad comment_id or video_id");
  const action = typeof raw.comment_action === "string" ? raw.comment_action : "";
  const parent = id(raw.parent_comment_id);
  return {
    event: b.event,
    userOpenId: b.user_openid,
    createTime,
    content: {
      comment_id: commentId,
      video_id: videoId,
      ...(parent && parent !== "0" && parent !== commentId ? { parent_comment_id: parent } : {}),
      comment_type: typeof raw.comment_type === "string" ? raw.comment_type : undefined,
      comment_action: action,
      unique_identifier: typeof raw.unique_identifier === "string" ? raw.unique_identifier : undefined,
      timestamp: typeof raw.timestamp === "number" && Number.isFinite(raw.timestamp) ? raw.timestamp : undefined,
      text: typeof raw.text === "string" ? raw.text : undefined,
    },
  };
}

/** The dedupe key of one delivery: the same change of the same comment. */
export function tiktokEventKey(e: TtWebhookEvent): string | null {
  if (!e.content) return null;
  return `${e.userOpenId}:${e.content.comment_id}:${e.content.comment_action}:${e.content.timestamp ?? e.createTime ?? 0}`.slice(0, 200);
}

/**
 * What a comment.update says happened, from the event alone: a new comment
 * (filed from its own copy: no name, and whether it's ours only from the
 * outbox), a delete, or a visibility change ("friends only" counts as hidden
 * from the public). Null for anything else.
 */
export function normalizeTtWebhook(businessId: string, c: TtWebhookContent, at = Date.now()): SocialChange | null {
  switch (c.comment_action) {
    case "insert": {
      const parent = c.comment_type === "reply" || c.parent_comment_id ? c.parent_comment_id : undefined;
      const when = typeof c.timestamp === "number" ? c.timestamp : at;
      const item = normalizeTtComment(businessId, {
        comment_id: c.comment_id,
        video_id: c.video_id,
        parent_comment_id: parent,
        unique_identifier: c.unique_identifier,
        create_time: Math.floor(when / 1000),
        text: c.text,
      });
      return item ? { type: "upsert", item } : null;
    }
    case "delete":
      return { type: "remove", platform: "tiktok", accountExternalId: businessId, messageId: c.comment_id };
    case "set_to_hidden":
    case "set_to_friends_only":
      return { type: "hidden", platform: "tiktok", accountExternalId: businessId, messageId: c.comment_id, hidden: true };
    case "set_to_public":
      return { type: "hidden", platform: "tiktok", accountExternalId: businessId, messageId: c.comment_id, hidden: false };
    default:
      return null;
  }
}
