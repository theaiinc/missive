import { describe, expect, it } from "vitest";
import { flattenIgComments, normalizeIgCommentChange, normalizeIgGraphComment, normalizeIgGraphMessage, normalizeIgMessagingEvent } from "../social/instagram-normalize";
import {
  COMMENT,
  COMMENTER_ID,
  GRAPH_IG_COMMENTS,
  GRAPH_IG_CONVERSATION_MESSAGES,
  GRAPH_MEDIA,
  IG_IMAGE_DM,
  IG_READ,
  IG_REACTION,
  IG_TEXT_DM,
  IG_UNSEND,
  IG_USER_ID,
  IGSID,
  MEDIA_ID,
  REPLY,
  T0,
  igEcho,
  ownReply,
} from "./fixtures/instagram";

const KEY = `${IG_USER_ID}:${IGSID}`;

describe("normalizeIgCommentChange (comments webhook)", () => {
  it("files a top-level comment as its own thread, under its media", () => {
    expect(normalizeIgCommentChange(IG_USER_ID, COMMENT, T0 / 1000)).toEqual({
      type: "upsert",
      item: {
        platform: "instagram",
        kind: "comment",
        accountExternalId: IG_USER_ID,
        threadKey: "17860000000000001",
        messageId: "17860000000000001",
        parentId: undefined,
        postId: MEDIA_ID,
        authorId: COMMENTER_ID,
        authorName: "@jane.trinh",
        fromAccount: false,
        text: "Does it come in green?",
        at: new Date(T0).toISOString(),
        attachments: [],
      },
    });
  });

  it("threads a reply (named comment_id) under its top-level comment", () => {
    const c = normalizeIgCommentChange(IG_USER_ID, REPLY);
    expect(c).toMatchObject({ type: "upsert", item: { threadKey: "17860000000000001", messageId: "17860000000000002", parentId: "17860000000000001", authorName: "@minh.do" } });
  });

  it("marks the account's own reply as fromAccount (an echo)", () => {
    expect(normalizeIgCommentChange(IG_USER_ID, ownReply("17860000000000010", "Yes!"))).toMatchObject({ item: { fromAccount: true, authorId: IG_USER_ID, threadKey: "17860000000000001" } });
  });

  it("skips other fields and broken values", () => {
    expect(normalizeIgCommentChange(IG_USER_ID, { field: "mentions", value: COMMENT.value })).toBeNull();
    expect(normalizeIgCommentChange(IG_USER_ID, { field: "comments", value: { ...COMMENT.value, media: undefined } })).toBeNull();
    expect(normalizeIgCommentChange(IG_USER_ID, { field: "comments", value: { ...COMMENT.value, from: undefined } })).toBeNull();
    expect(normalizeIgCommentChange(IG_USER_ID, { field: "comments", value: { ...COMMENT.value, id: "../x" } })).toBeNull();
    expect(normalizeIgCommentChange(IG_USER_ID, null)).toBeNull();
  });
});

describe("IG comments from the Graph API", () => {
  const media = GRAPH_MEDIA.data[0]!;

  it("reads a comment with the media's link and caption", () => {
    const item = normalizeIgGraphComment(IG_USER_ID, media, GRAPH_IG_COMMENTS.data[0]!);
    expect(item).toMatchObject({ threadKey: "17860000000000001", postId: MEDIA_ID, postUrl: "https://www.instagram.com/p/AbC123/", postExcerpt: "New colours are in.", authorName: "@jane.trinh", at: "2026-12-05T08:00:00.000Z" });
  });

  it("flattens replies into their thread, keeps only what's newer than the cursor, skips authorless comments", () => {
    const items = flattenIgComments(IG_USER_ID, media, GRAPH_IG_COMMENTS.data, new Date("2026-12-01T00:00:00Z"));
    expect(items.map((i) => [i.messageId, i.threadKey, i.fromAccount])).toEqual([
      ["17860000000000001", "17860000000000001", false],
      ["17860000000000002", "17860000000000001", false],
      ["17860000000000003", "17860000000000001", true],
    ]);
  });
});

describe("normalizeIgMessagingEvent (messages webhook)", () => {
  it("files a DM inbound in one thread per person, keyed by mid", () => {
    expect(normalizeIgMessagingEvent(IG_USER_ID, IG_TEXT_DM)).toEqual({
      type: "upsert",
      item: expect.objectContaining({
        platform: "instagram",
        kind: "dm",
        accountExternalId: IG_USER_ID,
        threadKey: KEY,
        messageId: IG_TEXT_DM.message.mid,
        authorId: IGSID,
        fromAccount: false,
        text: "Hi! Is the green one in stock?",
        at: new Date(T0 + 60_000).toISOString(),
      }),
    });
  });

  it("keeps image attachments", () => {
    expect(normalizeIgMessagingEvent(IG_USER_ID, IG_IMAGE_DM)).toMatchObject({ item: { attachments: [{ type: "image", url: IG_IMAGE_DM.message.attachments[0]!.payload.url }] } });
  });

  it("files an echo (is_echo inside messages) as outbound to the person, with no echoRef", () => {
    const c = normalizeIgMessagingEvent(IG_USER_ID, igEcho("aWdfZAG1faXRlbToxOklHTWVzc2FnZAUlEOjU=", "Yes, it is!"));
    expect(c).toMatchObject({ type: "upsert", item: { platform: "instagram", threadKey: KEY, fromAccount: true, authorId: IG_USER_ID, counterpartId: IGSID } });
    expect((c as { item: { echoRef?: string } }).item.echoRef).toBeUndefined();
  });

  it("turns an unsend into a removal and a read into a read receipt", () => {
    expect(normalizeIgMessagingEvent(IG_USER_ID, IG_UNSEND)).toEqual({ type: "remove", platform: "instagram", accountExternalId: IG_USER_ID, messageId: IG_UNSEND.message.mid });
    expect(normalizeIgMessagingEvent(IG_USER_ID, IG_READ)).toEqual({ type: "read", platform: "instagram", accountExternalId: IG_USER_ID, threadKey: KEY, at: new Date(IG_READ.timestamp).toISOString() });
  });

  it("ignores reactions", () => {
    expect(normalizeIgMessagingEvent(IG_USER_ID, IG_REACTION)).toBeNull();
  });
});

describe("normalizeIgGraphMessage (Conversations API, platform=instagram)", () => {
  it("reads both sides, naming the person by username", () => {
    const [ours, theirs] = GRAPH_IG_CONVERSATION_MESSAGES.messages.data.map((m) => normalizeIgGraphMessage(IG_USER_ID, IGSID, m));
    expect(ours).toMatchObject({ platform: "instagram", threadKey: KEY, fromAccount: true, counterpartId: IGSID, authorName: undefined });
    expect(theirs).toMatchObject({ platform: "instagram", threadKey: KEY, fromAccount: false, authorName: "@jane.trinh", messageId: IG_TEXT_DM.message.mid });
  });
});
