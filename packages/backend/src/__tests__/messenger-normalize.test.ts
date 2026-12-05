import { describe, expect, it } from "vitest";
import { dmThreadKey, normalizeGraphMessage, normalizeMessagingEvent, psidOf } from "../social/messenger-normalize";
import {
  DELIVERY,
  GRAPH_CONVERSATION_MESSAGES,
  IMAGE_MESSAGE,
  MS_PAGE_ID,
  OUR_APP_ID,
  PAGE_INBOX_APP_ID,
  PAGE_INBOX_ECHO,
  POSTBACK,
  PSID,
  READ,
  STICKER_MESSAGE,
  TEXT_MESSAGE,
  ourEcho,
} from "./fixtures/messenger";

const KEY = `${MS_PAGE_ID}:${PSID}`;

describe("normalizeMessagingEvent (Messenger webhook)", () => {
  it("files a person's message inbound, one thread per person per Page, keyed by mid", () => {
    const c = normalizeMessagingEvent(MS_PAGE_ID, TEXT_MESSAGE);
    expect(c).toEqual({
      type: "upsert",
      item: expect.objectContaining({
        platform: "messenger",
        kind: "dm",
        accountExternalId: MS_PAGE_ID,
        threadKey: KEY,
        messageId: "m_text-0001",
        authorId: PSID,
        fromAccount: false,
        text: "Hi, is the field kit back in stock?",
        at: "2026-12-05T08:00:00.000Z",
        attachments: [],
      }),
    });
    expect(dmThreadKey(MS_PAGE_ID, PSID)).toBe(KEY);
    expect(psidOf(KEY)).toBe(PSID);
    expect(psidOf("771234567890123_9001")).toBeNull();
  });

  it("keeps images and files as attachments (to be copied) and stickers as stickers", () => {
    const c = normalizeMessagingEvent(MS_PAGE_ID, IMAGE_MESSAGE);
    expect(c?.type === "upsert" && c.item.attachments).toEqual([
      { type: "image", url: IMAGE_MESSAGE.message.attachments[0]!.payload.url },
      { type: "file", url: IMAGE_MESSAGE.message.attachments[1]!.payload.url },
    ]);
    expect(c?.type === "upsert" && c.item.text).toBe("");
    const s = normalizeMessagingEvent(MS_PAGE_ID, STICKER_MESSAGE);
    expect(s?.type === "upsert" && s.item.attachments[0]!.type).toBe("sticker");
  });

  it("files an echo as outbound in the person's thread, with the app that sent it", () => {
    const c = normalizeMessagingEvent(MS_PAGE_ID, PAGE_INBOX_ECHO);
    expect(c?.type === "upsert" && c.item).toMatchObject({
      threadKey: KEY,
      messageId: "m_echo-inbox-0004",
      authorId: MS_PAGE_ID,
      fromAccount: true,
      counterpartId: PSID,
      appId: String(PAGE_INBOX_APP_ID),
    });
    expect(c?.type === "upsert" && c.item.echoRef).toBeUndefined();
  });

  it("reads our own send's outbox id from the echo's metadata (and nothing else that isn't one)", () => {
    const id = "6b0e6a52-3f0e-4a8e-9a63-5c2f0f9c1d11";
    const ours = normalizeMessagingEvent(MS_PAGE_ID, ourEcho("m_ours-1", "Hello", id));
    expect(ours?.type === "upsert" && ours.item).toMatchObject({ echoRef: id, appId: String(OUR_APP_ID), fromAccount: true });
    const odd = normalizeMessagingEvent(MS_PAGE_ID, ourEcho("m_ours-2", "Hello", "not-a-uuid'); drop"));
    expect(odd?.type === "upsert" && odd.item.echoRef).toBeUndefined();
  });

  it("files a postback as the person writing (it opens the 24 h window)", () => {
    const c = normalizeMessagingEvent(MS_PAGE_ID, POSTBACK);
    expect(c?.type === "upsert" && c.item).toMatchObject({ messageId: "m_postback-0005", fromAccount: false, authorId: PSID, text: "[Talk to a person]", threadKey: KEY });
    // No mid (older Graph versions): a key from the person and time, so a redelivery still dedupes.
    const old = normalizeMessagingEvent(MS_PAGE_ID, { ...POSTBACK, postback: { title: "Menu", payload: "MENU" } });
    expect(old?.type === "upsert" && old.item.messageId).toBe(`pb_${PSID}_${POSTBACK.timestamp}`);
  });

  it("turns a read receipt into a read change at the watermark", () => {
    expect(normalizeMessagingEvent(MS_PAGE_ID, READ)).toEqual({ type: "read", platform: "messenger", accountExternalId: MS_PAGE_ID, threadKey: KEY, at: new Date(READ.read.watermark).toISOString() });
  });

  it("skips deliveries, deleted messages, odd ids and events without a person", () => {
    expect(normalizeMessagingEvent(MS_PAGE_ID, DELIVERY)).toBeNull();
    expect(normalizeMessagingEvent(MS_PAGE_ID, { ...TEXT_MESSAGE, message: { ...TEXT_MESSAGE.message, is_deleted: true } })).toBeNull();
    expect(normalizeMessagingEvent(MS_PAGE_ID, { ...TEXT_MESSAGE, message: { mid: "m_<script>", text: "x" } })).toBeNull();
    expect(normalizeMessagingEvent(MS_PAGE_ID, { ...TEXT_MESSAGE, sender: { id: MS_PAGE_ID } })).toBeNull();
    expect(normalizeMessagingEvent(MS_PAGE_ID, { ...PAGE_INBOX_ECHO, recipient: { comment_id: "1_2" } })).toBeNull();
    expect(normalizeMessagingEvent(MS_PAGE_ID, null)).toBeNull();
    expect(normalizeMessagingEvent(MS_PAGE_ID, { ...TEXT_MESSAGE, message: { mid: "m_empty" } })).toBeNull();
  });
});

describe("normalizeGraphMessage (Conversations API)", () => {
  it("reads both sides of a conversation into the same thread and ids as the webhook", () => {
    const [ours, theirs] = GRAPH_CONVERSATION_MESSAGES.messages.data.map((m) => normalizeGraphMessage(MS_PAGE_ID, PSID, m));
    expect(theirs).toMatchObject({ threadKey: KEY, messageId: "m_text-0001", fromAccount: false, authorName: "Lan Pham", at: "2026-12-05T08:00:00.000Z" });
    expect(ours).toMatchObject({ threadKey: KEY, messageId: "m_echo-inbox-0004", fromAccount: true, counterpartId: PSID });
  });
});
