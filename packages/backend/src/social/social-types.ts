/**
 * The platform-neutral shape every social connector normalizes into
 * (Facebook, Messenger, Instagram, YouTube, LinkedIn, TikTok), and what the
 * team inbox stores: one thread per top-level comment, or per DM conversation.
 */

export type SocialPlatform = "facebook" | "messenger" | "instagram" | "youtube" | "linkedin" | "tiktok";
export const SOCIAL_PLATFORMS: SocialPlatform[] = ["facebook", "messenger", "instagram", "youtube", "linkedin", "tiktok"];

export const PLATFORM_NAMES: Record<SocialPlatform, string> = {
  facebook: "Facebook",
  messenger: "Messenger",
  instagram: "Instagram",
  youtube: "YouTube",
  linkedin: "LinkedIn",
  tiktok: "TikTok",
};

export type SocialAttachment = { type: "image" | "video" | "file" | "sticker" | "link"; url: string };

/** One comment or direct message, as a connector read it. */
export type SocialItem = {
  platform: SocialPlatform;
  kind: "comment" | "dm";
  /** The connected account it belongs to: Page id, IG user id, channel id, organization URN, TikTok business id. */
  accountExternalId: string;
  /** What groups it into a thread: the top-level comment's id, or "<account>:<person>" for a DM. */
  threadKey: string;
  /** The platform's id for this comment or message (dedupe key). */
  messageId: string;
  /** The comment this one answers, if any. */
  parentId?: string;
  /** The post, video or media it's under (comments). */
  postId?: string;
  postUrl?: string;
  postExcerpt?: string;
  authorId: string;
  authorName?: string;
  /** Written by the connected account itself (our reply, or its echo). */
  fromAccount: boolean;
  text: string;
  /** ISO time it was written. */
  at: string;
  permalink?: string;
  attachments: SocialAttachment[];
  /** Facebook/IG: whether one private reply may still be sent to this comment. */
  canReplyPrivately?: boolean;
  /** Messenger/IG: the app that sent an echo (ours or another inbox tool). */
  appId?: string;
  /**
   * Our own outbound item: the person it went to (a DM's PSID, a private
   * reply's commenter), so a thread Missive starts still knows who it's with.
   */
  counterpartId?: string;
  counterpartName?: string;
  /** Messenger echo: the `metadata` our send carried (the outbox item's id), to find who sent it. */
  echoRef?: string;
};

/** What a webhook or poll says happened. */
export type SocialChange =
  | { type: "upsert"; item: SocialItem }
  | { type: "remove"; platform: SocialPlatform; accountExternalId: string; messageId: string }
  | { type: "hidden"; platform: SocialPlatform; accountExternalId: string; messageId: string; hidden: boolean }
  /** Messenger message_reads: the person has seen everything the account sent up to `at`. */
  | { type: "read"; platform: SocialPlatform; accountExternalId: string; threadKey: string; at: string };

/** What the team can do to a thread or one of its messages. */
export type SocialActionKind = "reply" | "comment" | "private_reply" | "dm" | "hide" | "delete" | "like";

/** One queued outbound action's payload (sealed in social_outbox.payload_sealed). */
export type OutboxPayload = {
  /** The platform object it acts on: comment to reply to, post to comment on, message to hide... */
  targetId: string;
  text?: string;
  hidden?: boolean;
  /** Messenger: the person's PSID/IGSID, and the tag used outside the 24 h window. */
  recipientId?: string;
  tag?: "HUMAN_AGENT";
  /** An image to send with it (a public URL Meta fetches). */
  imageUrl?: string;
  /** ISO time after which it must not go (a private reply: 7 days after the comment). */
  notAfter?: string;
  /** YouTube delete: the comment is the channel's own (comments.delete); anyone else's is moderated as rejected. */
  own?: boolean;
};
