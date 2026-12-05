/**
 * Recorded-shape Facebook Page `feed` webhook entries (object "page"), as
 * Meta sends them for comments, with ids and names replaced. Shapes follow
 * developers.facebook.com/docs/graph-api/webhooks/reference/page/#feed.
 */

export const PAGE_ID = "104857600000001";
export const POST_ID = `${PAGE_ID}_771234567890123`;

const value = (v: Record<string, unknown>) => ({ field: "feed", value: { item: "comment", post_id: POST_ID, created_time: 1_796_450_000, ...v } });

export const TOP_LEVEL_COMMENT = value({
  verb: "add",
  comment_id: "771234567890123_9001",
  parent_id: POST_ID,
  from: { id: "6001", name: "Linh Nguyen" },
  message: "Do you ship to Hanoi?",
  post: { permalink_url: "https://www.facebook.com/bugmole/posts/771234567890123", status_type: "added_photos" },
});

export const REPLY_COMMENT = value({
  verb: "add",
  comment_id: "771234567890123_9002",
  parent_id: "771234567890123_9001",
  from: { id: "6002", name: "Minh Tran" },
  message: "Asking the same!",
  created_time: 1_796_450_060,
});

/** Our own reply as the Page, coming back through the webhook (the echo of a Missive send). */
export const PAGE_REPLY_ECHO = value({
  verb: "add",
  comment_id: "771234567890123_9003",
  parent_id: "771234567890123_9001",
  from: { id: PAGE_ID, name: "Bugmole" },
  message: "Yes, we ship everywhere in Vietnam.",
  created_time: 1_796_450_120,
});

export const EDITED_COMMENT = value({ ...TOP_LEVEL_COMMENT.value, verb: "edited", message: "Do you ship to Hanoi? (and Da Nang)" });
export const REMOVED_COMMENT = value({ verb: "remove", comment_id: "771234567890123_9002", parent_id: "771234567890123_9001", from: { id: "6002" } });
export const HIDDEN_COMMENT = value({ verb: "hide", comment_id: "771234567890123_9002", parent_id: "771234567890123_9001", from: { id: "6002" } });
export const PHOTO_COMMENT = value({
  verb: "add",
  comment_id: "771234567890123_9004",
  parent_id: POST_ID,
  from: { id: "6003", name: "An Pham" },
  message: "",
  photo: "https://scontent.xx.fbcdn.net/v/t39/photo.jpg",
});
/** Not a comment: a reaction on the post. Ignored. */
export const REACTION = { field: "feed", value: { item: "reaction", verb: "add", post_id: POST_ID, reaction_type: "like", from: { id: "6001" } } };

export const webhookBody = (...changes: unknown[]) => ({ object: "page", entry: [{ id: PAGE_ID, time: 1_796_450_200, changes }] });

/** A Graph API comments page (GET /{post-id}/comments?filter=stream), for backfill and reconciliation. */
export const GRAPH_COMMENTS = {
  data: [
    {
      id: "771234567890123_9001",
      message: "Do you ship to Hanoi?",
      created_time: "2026-12-05T06:33:20+0000",
      from: { id: "6001", name: "Linh Nguyen" },
      permalink_url: "https://www.facebook.com/bugmole/posts/771234567890123?comment_id=9001",
      can_reply_privately: true,
    },
    {
      id: "771234567890123_9002",
      message: "Asking the same!",
      created_time: "2026-12-05T06:34:20+0000",
      from: { id: "6002", name: "Minh Tran" },
      parent: { id: "771234567890123_9001" },
    },
  ],
};
export const GRAPH_POST = { id: POST_ID, message: "New drop: the Bugmole field kit.\nShips this week.", permalink_url: "https://www.facebook.com/bugmole/posts/771234567890123" };
