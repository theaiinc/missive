/**
 * Recorded-shape Messenger webhook events (object "page", entry[].messaging[]),
 * with ids and names replaced. Shapes follow
 * developers.facebook.com/docs/messenger-platform/reference/webhook-events/
 * (messages, message-echoes, messaging_postbacks, message-reads).
 */

export const MS_PAGE_ID = "104857600000002";
export const PSID = "7100000000000001";
/** The Page inbox (Meta Business Suite) app id on echoes, v12+. */
export const PAGE_INBOX_APP_ID = 26390203743090;
export const OUR_APP_ID = 1517776481860111;

const T0 = Date.parse("2026-12-05T08:00:00Z");

export const TEXT_MESSAGE = {
  sender: { id: PSID },
  recipient: { id: MS_PAGE_ID },
  timestamp: T0,
  message: { mid: "m_text-0001", text: "Hi, is the field kit back in stock?" },
};

export const IMAGE_MESSAGE = {
  sender: { id: PSID },
  recipient: { id: MS_PAGE_ID },
  timestamp: T0 + 30_000,
  message: {
    mid: "m_image-0002",
    attachments: [
      { type: "image", payload: { url: "https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1&signature=x" } },
      { type: "file", payload: { url: "https://cdn.fbsbx.com/v/t59/receipt.pdf" } },
    ],
  },
};

export const STICKER_MESSAGE = {
  sender: { id: PSID },
  recipient: { id: MS_PAGE_ID },
  timestamp: T0 + 40_000,
  message: { mid: "m_sticker-0003", sticker_id: 369239263222822, attachments: [{ type: "image", payload: { url: "https://scontent.xx.fbcdn.net/sticker.png", sticker_id: 369239263222822 } }] },
};

/** Something the Page sent from Meta Business Suite (not Missive): an echo with the Page inbox's app id. */
export const PAGE_INBOX_ECHO = {
  sender: { id: MS_PAGE_ID },
  recipient: { id: PSID },
  timestamp: T0 + 60_000,
  message: { is_echo: true, app_id: PAGE_INBOX_APP_ID, mid: "m_echo-inbox-0004", text: "Yes! Restocked this morning." },
};

/** The echo of a Missive send: our app id, the outbox id as metadata. */
export const ourEcho = (mid: string, text: string, metadata?: string) => ({
  sender: { id: MS_PAGE_ID },
  recipient: { id: PSID },
  timestamp: T0 + 90_000,
  message: { is_echo: true, app_id: OUR_APP_ID, mid, text, ...(metadata ? { metadata } : {}) },
});

export const POSTBACK = {
  sender: { id: PSID },
  recipient: { id: MS_PAGE_ID },
  timestamp: T0 + 120_000,
  postback: { mid: "m_postback-0005", title: "Talk to a person", payload: "HUMAN" },
};

export const READ = {
  sender: { id: PSID },
  recipient: { id: MS_PAGE_ID },
  timestamp: T0 + 180_000,
  read: { watermark: T0 + 150_000 },
};

export const DELIVERY = {
  sender: { id: PSID },
  recipient: { id: MS_PAGE_ID },
  timestamp: T0 + 100_000,
  delivery: { mids: ["m_echo-inbox-0004"], watermark: T0 + 90_000 },
};

export const messagingBody = (...messaging: unknown[]) => ({ object: "page", entry: [{ id: MS_PAGE_ID, time: T0, messaging }] });

/** Conversations API answers (backfill / reconciliation). */
export const GRAPH_CONVERSATIONS = {
  data: [{ id: "t_10000001", updated_time: "2026-12-05T08:02:00+0000", participants: { data: [{ id: PSID, name: "Lan Pham" }, { id: MS_PAGE_ID, name: "Bugmole" }] } }],
};
export const GRAPH_CONVERSATION_MESSAGES = {
  id: "t_10000001",
  messages: {
    data: [
      { id: "m_echo-inbox-0004", created_time: "2026-12-05T08:01:00+0000", message: "Yes! Restocked this morning.", from: { id: MS_PAGE_ID, name: "Bugmole" } },
      { id: "m_text-0001", created_time: "2026-12-05T08:00:00+0000", message: "Hi, is the field kit back in stock?", from: { id: PSID, name: "Lan Pham" } },
    ],
  },
};
