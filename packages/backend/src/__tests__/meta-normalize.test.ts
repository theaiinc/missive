import { describe, expect, it } from "vitest";
import { excerpt, normalizeFeedChange, normalizeGraphComment } from "../social/meta-normalize";
import {
  EDITED_COMMENT,
  GRAPH_COMMENTS,
  GRAPH_POST,
  HIDDEN_COMMENT,
  PAGE_ID,
  PAGE_REPLY_ECHO,
  PHOTO_COMMENT,
  POST_ID,
  REACTION,
  REMOVED_COMMENT,
  REPLY_COMMENT,
  TOP_LEVEL_COMMENT,
} from "./fixtures/meta-feed";

describe("normalizeFeedChange (Facebook feed webhook)", () => {
  it("makes a top-level comment its own thread", () => {
    const c = normalizeFeedChange(PAGE_ID, TOP_LEVEL_COMMENT);
    expect(c).toMatchObject({
      type: "upsert",
      item: {
        platform: "facebook",
        kind: "comment",
        accountExternalId: PAGE_ID,
        threadKey: "771234567890123_9001",
        messageId: "771234567890123_9001",
        parentId: undefined,
        postId: POST_ID,
        postUrl: "https://www.facebook.com/bugmole/posts/771234567890123",
        authorId: "6001",
        authorName: "Linh Nguyen",
        fromAccount: false,
        text: "Do you ship to Hanoi?",
        at: "2026-12-05T05:53:20.000Z",
      },
    });
  });

  it("files a reply in its top-level comment's thread", () => {
    const c = normalizeFeedChange(PAGE_ID, REPLY_COMMENT);
    expect(c).toMatchObject({ type: "upsert", item: { threadKey: "771234567890123_9001", messageId: "771234567890123_9002", parentId: "771234567890123_9001" } });
  });

  it("marks the Page's own comment (our echo) as from the account", () => {
    const c = normalizeFeedChange(PAGE_ID, PAGE_REPLY_ECHO);
    expect(c).toMatchObject({ type: "upsert", item: { fromAccount: true, threadKey: "771234567890123_9001", messageId: "771234567890123_9003" } });
  });

  it("treats an edit as the same message with new text", () => {
    const c = normalizeFeedChange(PAGE_ID, EDITED_COMMENT);
    expect(c).toMatchObject({ type: "upsert", item: { messageId: "771234567890123_9001", text: "Do you ship to Hanoi? (and Da Nang)" } });
  });

  it("turns removals and hides into their own changes", () => {
    expect(normalizeFeedChange(PAGE_ID, REMOVED_COMMENT)).toEqual({ type: "remove", platform: "facebook", accountExternalId: PAGE_ID, messageId: "771234567890123_9002" });
    expect(normalizeFeedChange(PAGE_ID, HIDDEN_COMMENT)).toEqual({ type: "hidden", platform: "facebook", accountExternalId: PAGE_ID, messageId: "771234567890123_9002", hidden: true });
  });

  it("keeps a photo comment's image to copy in", () => {
    const c = normalizeFeedChange(PAGE_ID, PHOTO_COMMENT);
    expect(c).toMatchObject({ type: "upsert", item: { text: "", attachments: [{ type: "image", url: "https://scontent.xx.fbcdn.net/v/t39/photo.jpg" }] } });
  });

  it("ignores what isn't a usable comment", () => {
    expect(normalizeFeedChange(PAGE_ID, REACTION)).toBeNull();
    expect(normalizeFeedChange(PAGE_ID, { field: "messages", value: {} })).toBeNull();
    expect(normalizeFeedChange(PAGE_ID, null)).toBeNull();
    expect(normalizeFeedChange(PAGE_ID, { field: "feed", value: { item: "comment", verb: "add", comment_id: "x y", post_id: POST_ID, from: { id: "1" } } })).toBeNull();
    expect(normalizeFeedChange(PAGE_ID, { field: "feed", value: { item: "comment", verb: "add", comment_id: "1_2", post_id: POST_ID } })).toBeNull();
    // An http (not https) media link is never fetched.
    const c = normalizeFeedChange(PAGE_ID, { ...PHOTO_COMMENT, value: { ...PHOTO_COMMENT.value, photo: "http://example.com/x.jpg" } });
    expect(c).toMatchObject({ item: { attachments: [] } });
  });
});

describe("normalizeGraphComment (backfill and reconciliation)", () => {
  it("reads the same threads the webhook would make", () => {
    const [top, reply] = GRAPH_COMMENTS.data.map((c) => normalizeGraphComment(PAGE_ID, GRAPH_POST, c));
    expect(top).toMatchObject({ threadKey: "771234567890123_9001", messageId: "771234567890123_9001", canReplyPrivately: true, postExcerpt: "New drop: the Bugmole field kit." });
    expect(reply).toMatchObject({ threadKey: "771234567890123_9001", messageId: "771234567890123_9002", parentId: "771234567890123_9001", at: "2026-12-05T06:34:20.000Z" });
    // Same thread and message keys as the webhook's: the two dedupe.
    expect(top!.threadKey).toBe(normalizeFeedChange(PAGE_ID, TOP_LEVEL_COMMENT)!.type === "upsert" ? "771234567890123_9001" : "");
  });

  it("shortens a post to its first line", () => {
    expect(excerpt("\n  Hello world \nmore")).toBe("Hello world");
    expect(excerpt("x".repeat(200))).toHaveLength(140);
    expect(excerpt("   ")).toBeUndefined();
  });
});
