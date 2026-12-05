import { afterEach, describe, expect, it, vi } from "vitest";
import { createLinkTracker } from "@theaiinc/argus-sdk";
import { classifyMetaError, graphVersion, META_LOGIN_SCOPES, MESSENGER_WEBHOOK_FIELDS, MetaApi, metaLoginUrl } from "../social/meta-api";
import { setSocialTrackerForTests } from "../social/argus";
import { MessengerAdapter } from "../social/messenger.adapter";
import { FacebookAdapter } from "../social/facebook.adapter";
import { SocialRuleError } from "../social/platform";
import { GRAPH_CONVERSATION_MESSAGES, GRAPH_CONVERSATIONS, MS_PAGE_ID, PSID } from "./fixtures/messenger";

const TOKEN = "EAAB-page-token-for-tests";
const NOW = Date.parse("2026-12-05T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

/** A fake Graph API answering by "METHOD path"; records every call. */
function fakeFetch(routes: Record<string, unknown | ((body: any) => unknown)>) {
  const calls: { url: string; method: string; path: string; headers: Record<string, string>; body: any }[] = [];
  let n = 0;
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    const path = u.pathname.replace(/^\/v\d+\.\d+\//, "");
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: String(url), method, path, headers: (init?.headers ?? {}) as Record<string, string>, body });
    const route = routes[`${method} ${path}`];
    const json = typeof route === "function" ? route(body) : (route ?? (method === "POST" && path.endsWith("/messages") ? { recipient_id: PSID, message_id: `m_sent-${++n}` } : { error: { message: "Unsupported", code: 100 } }));
    return new Response(JSON.stringify(json), { status: (json as { error?: unknown }).error ? 400 : 200 });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const ctx = (externalId = MS_PAGE_ID) => ({ account: { externalId, displayName: "Bugmole" } as never, credentials: { pageId: externalId, pageAccessToken: TOKEN }, saveCredentials: vi.fn() });
const dmRow = (payload: Record<string, unknown>) => ({ id: "6b0e6a52-3f0e-4a8e-9a63-5c2f0f9c1d11", kind: "dm", payload }) as never;
const thread = (lastInboundAt: string | null) => ({ threadKey: `${MS_PAGE_ID}:${PSID}`, authorExternalId: PSID, postId: null, lastInboundAt });

afterEach(() => setSocialTrackerForTests(undefined));

describe("Send API request shape", () => {
  it("sends a standard reply within 24 h, with the token in the Authorization header and never in the URL", async () => {
    const { fetchImpl, calls } = fakeFetch({});
    const result = await new MessengerAdapter(fetchImpl, () => NOW).perform(ctx(), dmRow({ targetId: "x", text: "Yes, back in stock!" }), thread(hoursAgo(2)));
    expect(result).toEqual({ platformId: "m_sent-1" });
    const [call] = calls;
    expect(call!.url).toBe(`https://graph.facebook.com/${graphVersion()}/${MS_PAGE_ID}/messages`);
    expect(call!.url).not.toContain(TOKEN);
    expect(call!.url).not.toContain("access_token");
    expect(call!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(call!.body).toEqual({
      recipient: { id: PSID },
      messaging_type: "RESPONSE",
      message: { text: "Yes, back in stock!", metadata: "6b0e6a52-3f0e-4a8e-9a63-5c2f0f9c1d11" },
    });
  });

  it("tags a reply between 24 h and 7 days as a human agent's", async () => {
    const { fetchImpl, calls } = fakeFetch({});
    await new MessengerAdapter(fetchImpl, () => NOW).perform(ctx(), dmRow({ targetId: "x", text: "Following up", tag: "HUMAN_AGENT" }), thread(hoursAgo(30)));
    expect(calls[0]!.body).toMatchObject({ messaging_type: "MESSAGE_TAG", tag: "HUMAN_AGENT", recipient: { id: PSID } });
  });

  it("refuses after 7 days without calling Meta", async () => {
    const { fetchImpl, calls } = fakeFetch({});
    const err = await new MessengerAdapter(fetchImpl, () => NOW).perform(ctx(), dmRow({ targetId: "x", text: "Too late" }), thread(hoursAgo(24 * 7 + 1))).catch((e) => e);
    expect(err).toBeInstanceOf(SocialRuleError);
    expect(err.getStatus()).toBe(422);
    expect(calls).toHaveLength(0);
  });

  it("sends an image as an attachment by URL, then the words as a second message", async () => {
    const { fetchImpl, calls } = fakeFetch({});
    const result = await new MessengerAdapter(fetchImpl, () => NOW).perform(ctx(), dmRow({ targetId: "x", text: "Here it is", imageUrl: "https://cdn.example.com/kit.jpg" }), thread(hoursAgo(1)));
    expect(calls.map((c) => c.body.message)).toEqual([
      { attachment: { type: "image", payload: { url: "https://cdn.example.com/kit.jpg", is_reusable: true } }, metadata: "6b0e6a52-3f0e-4a8e-9a63-5c2f0f9c1d11" },
      { text: "Here it is", metadata: "6b0e6a52-3f0e-4a8e-9a63-5c2f0f9c1d11" },
    ]);
    expect(result.platformId).toBe("m_sent-2");
  });

  it("sends a private reply to the comment (recipient.comment_id) and threads it with the person", async () => {
    const { fetchImpl, calls } = fakeFetch({});
    const row = { id: "6b0e6a52-3f0e-4a8e-9a63-5c2f0f9c1d11", kind: "private_reply", payload: { targetId: "771234567890123_9001", text: "We've sent you the details" } } as never;
    const result = await new FacebookAdapter(fetchImpl).perform(ctx(), row, { threadKey: "771234567890123_9001", authorExternalId: "6001", authorName: "Linh Nguyen", postId: null });
    expect(calls[0]).toMatchObject({ method: "POST", path: `${MS_PAGE_ID}/messages`, body: { recipient: { comment_id: "771234567890123_9001" }, message: { text: "We've sent you the details" } } });
    expect(calls[0]!.url).not.toContain(TOKEN);
    expect(result.platformId).toBe("m_sent-1");
    expect(result.filed).toMatchObject({ platform: "messenger", kind: "dm", threadKey: `${MS_PAGE_ID}:${PSID}`, fromAccount: true, counterpartId: PSID, counterpartName: "Linh Nguyen" });
  });

  it("classifies Messenger's rule errors as never-retried policy", () => {
    expect(classifyMetaError(400, 10, 2018278)).toBe("policy"); // outside the window
    expect(classifyMetaError(400, 100, 2534025)).toBe("policy"); // private reply already sent / too old
    expect(classifyMetaError(400, 551, 1545041)).toBe("policy"); // person unavailable
    expect(classifyMetaError(400, 613, 2534040)).toBe("rate_limit");
  });

  it("asks for pages_messaging at login and subscribes the messaging webhooks", () => {
    const url = new URL(metaLoginUrl({ appId: "1", appSecret: "s", redirectUri: "https://x/cb" }, "st", META_LOGIN_SCOPES));
    expect(url.searchParams.get("scope")!.split(",")).toEqual(expect.arrayContaining(["pages_messaging", "pages_manage_metadata", "pages_manage_engagement"]));
    expect(MESSENGER_WEBHOOK_FIELDS).toEqual(["messages", "messaging_postbacks", "message_echoes", "message_reads"]);
  });
});

describe("Messenger and Argus", () => {
  it("records every Messenger call as messenger, failures included", async () => {
    const tracker = createLinkTracker({ fetch: vi.fn() } as never, { service: "missive" });
    setSocialTrackerForTests(tracker);
    const { fetchImpl } = fakeFetch({ [`POST ${MS_PAGE_ID}/messages`]: (body: any) => (body.message.text === "fail" ? { error: { message: "Too many", code: 613 } } : { recipient_id: PSID, message_id: "m_ok" }) });
    const api = new MetaApi(TOKEN, "messenger", fetchImpl);
    await api.sendMessage(MS_PAGE_ID, { recipient: { id: PSID }, messaging_type: "RESPONSE", message: { text: "ok" } });
    await api.sendMessage(MS_PAGE_ID, { recipient: { id: PSID }, messaging_type: "RESPONSE", message: { text: "fail" } }).catch(() => undefined);
    const [window] = tracker.pending();
    expect(window).toMatchObject({ target: "messenger", ok: 1, failed: 1, failures: { rate_limited: 1 } });
  });

  it("tracks the adapter's sends and private replies as messenger too", async () => {
    const tracker = createLinkTracker({ fetch: vi.fn() } as never, { service: "missive" });
    setSocialTrackerForTests(tracker);
    const { fetchImpl } = fakeFetch({});
    await new MessengerAdapter(fetchImpl, () => NOW).perform(ctx(), dmRow({ targetId: "x", text: "hi" }), thread(hoursAgo(1)));
    await new FacebookAdapter(fetchImpl).perform(ctx(), { id: "r", kind: "private_reply", payload: { targetId: "1_2", text: "hi" } } as never);
    expect(tracker.pending()).toMatchObject([{ target: "messenger", ok: 2 }]);
  });
});

describe("MessengerAdapter.poll (Conversations API)", () => {
  it("reads recently active conversations' messages since the cursor", async () => {
    const { fetchImpl, calls } = fakeFetch({
      [`GET ${MS_PAGE_ID}/conversations`]: GRAPH_CONVERSATIONS,
      "GET t_10000001": GRAPH_CONVERSATION_MESSAGES,
    });
    const items = await new MessengerAdapter(fetchImpl).poll(ctx(), new Date("2026-12-05T07:00:00Z"));
    expect(items.map((i) => [i.threadKey, i.messageId, i.fromAccount])).toEqual([
      [`${MS_PAGE_ID}:${PSID}`, "m_echo-inbox-0004", true],
      [`${MS_PAGE_ID}:${PSID}`, "m_text-0001", false],
    ]);
    expect(new URL(calls[0]!.url).searchParams.get("platform")).toBe("messenger");
    expect(new URL(calls[1]!.url).searchParams.get("fields")).toMatch(/^messages\.limit\(20\)/);
    // Nothing newer than the cursor: stops after the conversation list.
    const later = fakeFetch({ [`GET ${MS_PAGE_ID}/conversations`]: GRAPH_CONVERSATIONS });
    expect(await new MessengerAdapter(later.fetchImpl).poll(ctx(), new Date("2026-12-05T09:00:00Z"))).toEqual([]);
    expect(later.calls).toHaveLength(1);
  });
});
