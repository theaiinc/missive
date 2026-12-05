import { excerpt } from "./meta-normalize";
import { ORG_URN, parseCommentUrn, POST_URN, postWebUrl, type LiComment } from "./linkedin-api";
import type { SocialChange, SocialItem } from "./social-types";

/**
 * LinkedIn company Page comments → SocialItem (Phase 5).
 *
 * One thread per top-level comment: threadKey = the top-level comment's URN
 * (canonical, `urn:li:comment:(urn:li:activity:…,…)`); a nested reply's
 * parentComment names it. messageId = the comment's own URN, which is also
 * what our sends return, so a reply's echo (webhook or poll) lands on the
 * same row. The organization's post is the "post".
 *
 * Assumptions (UNVERIFIED live): LinkedIn nests comments one level deep, so a
 * reply's parentComment is always the top-level comment; and the Comments API
 * doesn't name commenters (person names need lookups the Community
 * Management scopes don't grant), so a commenter shows by URN only.
 */

/** One comment as an item; null without a URN or a time. */
export function normalizeLiComment(orgUrn: string, c: LiComment, post?: { urn?: string; text?: string }): SocialItem | null {
  const parsed = parseCommentUrn(c.commentUrn) ?? (c.id && c.object ? parseCommentUrn(`urn:li:comment:(${c.object},${c.id})`) : null);
  const at = c.created?.time;
  if (!parsed || typeof at !== "number" || !Number.isFinite(at)) return null;
  const parent = parseCommentUrn(c.parentComment);
  const postUrn = c.object && POST_URN.test(c.object) ? c.object : (post?.urn ?? parsed.parent);
  const actor = c.actor ?? c.created?.actor ?? "urn:li:person:unknown";
  return {
    platform: "linkedin",
    kind: "comment",
    accountExternalId: orgUrn,
    threadKey: parent?.urn ?? parsed.urn,
    messageId: parsed.urn,
    parentId: parent?.urn,
    postId: postUrn,
    postUrl: postWebUrl(postUrn),
    postExcerpt: post?.text ? excerpt(post.text) : undefined,
    authorId: actor,
    // The Page's own comments are ours (sent from Missive, or from LinkedIn by an admin).
    fromAccount: actor === orgUrn,
    text: c.message?.text ?? "",
    at: new Date(at).toISOString(),
    // UNVERIFIED: LinkedIn's comment deep link (the post's page, highlighting the comment).
    permalink: `${postWebUrl(parsed.parent)}?commentUrn=${encodeURIComponent(parsed.urn)}`,
    attachments: [],
  };
}

/** An ORGANIZATION_SOCIAL_ACTION_NOTIFICATIONS notification (the fields we read). */
export type LiNotification = {
  notificationId?: number | string;
  organizationalEntity?: string;
  action?: string;
  sourcePost?: string;
  generatedActivity?: string;
  decoratedGeneratedActivity?: { comment?: { entity?: string; owner?: string; object?: string; text?: string } };
  lastModifiedAt?: number;
  subscriber?: string;
};

/** Actions that touch a comment; LIKE, SHARE and SHARE_MENTION aren't inbox items. */
export const COMMENT_ACTIONS = new Set(["COMMENT", "ADMIN_COMMENT", "COMMENT_EDIT", "COMMENT_DELETE"]);

/** The comment a notification is about (canonical URN), or null when it isn't about one. */
export function notificationComment(n: LiNotification): string | null {
  if (!n.action || !COMMENT_ACTIONS.has(n.action)) return null;
  return parseCommentUrn(n.decoratedGeneratedActivity?.comment?.entity)?.urn ?? parseCommentUrn(n.generatedActivity)?.urn ?? null;
}

/**
 * What a notification says happened, from the notification alone: a delete
 * removes the comment; a new or edited comment is filed from its decorated
 * copy. Used when the comment can't be read through the API (the webhook's
 * copy doesn't say whether it's a reply, so it files as top-level).
 */
export function normalizeLiNotification(orgUrn: string, n: LiNotification): SocialChange | null {
  const urn = notificationComment(n);
  if (!urn) return null;
  if (n.action === "COMMENT_DELETE") return { type: "remove", platform: "linkedin", accountExternalId: orgUrn, messageId: urn };
  const d = n.decoratedGeneratedActivity?.comment;
  const parsed = parseCommentUrn(urn)!;
  const item = normalizeLiComment(orgUrn, {
    commentUrn: urn,
    actor: d?.owner,
    object: d?.object && POST_URN.test(d.object) ? d.object : n.sourcePost && POST_URN.test(n.sourcePost) ? n.sourcePost : parsed.parent,
    message: { text: d?.text ?? "" },
    created: { time: typeof n.lastModifiedAt === "number" ? n.lastModifiedAt : Date.now() },
  });
  return item ? { type: "upsert", item } : null;
}

export type LiWebhookBody = { type: string; notifications: LiNotification[] };

export class LinkedInEventError extends Error {}

/** A LinkedIn webhook body, validated (or throws LinkedInEventError). */
export function parseLinkedInEvent(body: unknown): LiWebhookBody {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new LinkedInEventError("Expected a JSON object");
  const { type, notifications } = body as { type?: unknown; notifications?: unknown };
  if (type !== "ORGANIZATION_SOCIAL_ACTION_NOTIFICATIONS") throw new LinkedInEventError("Unsupported type");
  if (!Array.isArray(notifications) || notifications.length > 100) throw new LinkedInEventError("Expected notifications[]");
  const out: LiNotification[] = [];
  for (const n of notifications) {
    if (!n || typeof n !== "object" || Array.isArray(n)) throw new LinkedInEventError("Bad notification");
    const { notificationId, organizationalEntity } = n as LiNotification;
    if ((typeof notificationId !== "number" && typeof notificationId !== "string") || !/^[\w-]{1,64}$/.test(String(notificationId))) throw new LinkedInEventError("Bad notificationId");
    if (typeof organizationalEntity !== "string" || !ORG_URN.test(organizationalEntity)) throw new LinkedInEventError("Bad organizationalEntity");
    out.push(n as LiNotification);
  }
  return { type, notifications: out };
}
