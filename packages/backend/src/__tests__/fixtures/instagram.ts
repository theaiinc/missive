/**
 * Recorded-shape Instagram webhook events (object "instagram") and Graph API
 * answers, with ids and names replaced. Shapes follow
 * developers.facebook.com/documentation/instagram-platform/webhooks/fields
 * (comments, messages) and the IG Comment / IG Media references, as noted in
 * social-api-reference.md §3.
 */

/** The Facebook Page the IG account is linked to. */
export const IG_PAGE_ID = "104857600000003";
/** The IG professional account (instagram_business_account id; entry[].id on its webhooks). */
export const IG_USER_ID = "17841400000000001";
/** A person's Instagram-scoped id for this account. */
export const IGSID = "6100000000000001";
export const COMMENTER_ID = "17841400000000099";
export const MEDIA_ID = "17900000000000001";

export const T0 = Date.parse("2026-12-05T08:00:00Z");
const T0s = Math.floor(T0 / 1000);

/** A top-level comment (the examples page names it `comment_id`, older ones `id`: this one uses `id`). */
export const COMMENT = {
  field: "comments",
  value: {
    from: { id: COMMENTER_ID, username: "jane.trinh" },
    id: "17860000000000001",
    text: "Does it come in green?",
    media: { id: MEDIA_ID, media_product_type: "FEED" },
  },
};

/** A reply to that comment by someone else, named `comment_id` like the examples page. */
export const REPLY = {
  field: "comments",
  value: {
    from: { id: "17841400000000098", username: "minh.do" },
    comment_id: "17860000000000002",
    text: "@jane.trinh I asked the same!",
    media: { id: MEDIA_ID, media_product_type: "FEED" },
    parent_id: "17860000000000001",
  },
};

/** Our own reply coming back as a comments webhook (if Meta sends it): from = the IG account. */
export const ownReply = (id: string, text: string) => ({
  field: "comments",
  value: { from: { id: IG_USER_ID, username: "bugmole" }, id, text, media: { id: MEDIA_ID, media_product_type: "FEED" }, parent_id: "17860000000000001" },
});

export const commentsBody = (...changes: unknown[]) => ({ object: "instagram", entry: [{ id: IG_USER_ID, time: T0s, changes }] });

/** An inbound DM: sender = the person (IGSID), recipient = the IG account. */
export const IG_TEXT_DM = {
  sender: { id: IGSID },
  recipient: { id: IG_USER_ID },
  timestamp: T0 + 60_000,
  message: { mid: "aWdfZAG1faXRlbToxOklHTWVzc2FnZAUlEOjE3ODQxNDAwMDAwMDAwMDAxOjM0MDI4MjM2Njg0MTcxMDMwMDk0OTEyODE=", text: "Hi! Is the green one in stock?" },
};

export const IG_IMAGE_DM = {
  sender: { id: IGSID },
  recipient: { id: IG_USER_ID },
  timestamp: T0 + 90_000,
  message: { mid: "aWdfZAG1faXRlbToxOklHTWVzc2FnZAUlEOjI=", attachments: [{ type: "image", payload: { url: "https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=2&signature=y" } }] },
};

/** An echo: something the IG account sent (from Missive or the Instagram app), inside `messages` with is_echo. */
export const igEcho = (mid: string, text: string) => ({
  sender: { id: IG_USER_ID },
  recipient: { id: IGSID },
  timestamp: T0 + 120_000,
  message: { mid, text, is_echo: true },
});

/** The person unsent a message. */
export const IG_UNSEND = {
  sender: { id: IGSID },
  recipient: { id: IG_USER_ID },
  timestamp: T0 + 150_000,
  message: { mid: "aWdfZAG1faXRlbToxOklHTWVzc2FnZAUlEOjI=", is_deleted: true },
};

/** Instagram's read event names a mid, no watermark: the event's time stands in. */
export const IG_READ = {
  sender: { id: IGSID },
  recipient: { id: IG_USER_ID },
  timestamp: T0 + 180_000,
  read: { mid: "aWdfZAG1faXRlbToxOklHTWVzc2FnZAUlEOjM=" },
};

/** A reaction: ignored. */
export const IG_REACTION = {
  sender: { id: IGSID },
  recipient: { id: IG_USER_ID },
  timestamp: T0 + 200_000,
  reaction: { mid: "aWdfZAG1faXRlbToxOklHTWVzc2FnZAUlEOjM=", action: "react", reaction: "love", emoji: "❤️" },
};

export const messagesBody = (...messaging: unknown[]) => ({ object: "instagram", entry: [{ id: IG_USER_ID, time: T0s, messaging }] });

/** GET /{page-id}?fields=instagram_business_account{...} */
export const LINKED_IG = { id: IG_PAGE_ID, instagram_business_account: { id: IG_USER_ID, username: "bugmole", name: "Bugmole" } };

/** GET /{ig-user-id}/media */
export const GRAPH_MEDIA = {
  data: [
    { id: MEDIA_ID, caption: "New colours are in.\nGreen, sand and black.", permalink: "https://www.instagram.com/p/AbC123/", timestamp: "2026-12-04T10:00:00+0000", media_product_type: "FEED", comments_count: 3 },
    { id: "17900000000000002", caption: "Quiet one", permalink: "https://www.instagram.com/p/AbC124/", timestamp: "2026-12-01T10:00:00+0000", media_product_type: "FEED", comments_count: 0 },
  ],
};

/** GET /{ig-media-id}/comments: top-level comments with replies nested. */
export const GRAPH_IG_COMMENTS = {
  data: [
    {
      id: "17860000000000001",
      text: "Does it come in green?",
      timestamp: "2026-12-05T08:00:00+0000",
      username: "jane.trinh",
      from: { id: COMMENTER_ID, username: "jane.trinh" },
      hidden: false,
      replies: {
        data: [
          { id: "17860000000000002", text: "@jane.trinh I asked the same!", timestamp: "2026-12-05T08:05:00+0000", from: { id: "17841400000000098", username: "minh.do" } },
          { id: "17860000000000003", text: "Yes, green is in!", timestamp: "2026-12-05T08:10:00+0000", from: { id: IG_USER_ID, username: "bugmole" } },
        ],
      },
    },
    { id: "17860000000000004", text: "Old one", timestamp: "2026-11-20T08:00:00+0000", from: { id: "17841400000000097", username: "old.timer" } },
    // No `from` (a restricted commenter, or missing instagram_manage_comments): skipped.
    { id: "17860000000000005", text: "Who am I?", timestamp: "2026-12-05T09:00:00+0000" },
  ],
};

/** Conversations API, platform=instagram. */
export const GRAPH_IG_CONVERSATIONS = {
  data: [{ id: "aWdfZAG06MTpJR01lc3NhZA2VUaHJlYWQ6MQ", updated_time: "2026-12-05T08:02:00+0000", participants: { data: [{ id: IG_USER_ID, username: "bugmole" }, { id: IGSID, username: "jane.trinh" }] } }],
};
export const GRAPH_IG_CONVERSATION_MESSAGES = {
  id: "aWdfZAG06MTpJR01lc3NhZA2VUaHJlYWQ6MQ",
  messages: {
    data: [
      { id: "aWdfZAG1faXRlbToxOklHTWVzc2FnZAUlEOjk=", created_time: "2026-12-05T08:02:00+0000", message: "Yes, size M and L.", from: { id: IG_USER_ID, username: "bugmole" } },
      { id: IG_TEXT_DM.message.mid, created_time: "2026-12-05T08:01:00+0000", message: "Hi! Is the green one in stock?", from: { id: IGSID, username: "jane.trinh" } },
    ],
  },
};
