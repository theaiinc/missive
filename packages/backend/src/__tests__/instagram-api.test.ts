import { afterEach, describe, expect, it, vi } from "vitest";
import { createLinkTracker } from "@theaiinc/argus-sdk";
import { setSocialTrackerForTests } from "../social/argus";
import { checkIgText, InstagramAdapter } from "../social/instagram.adapter";
import { graphVersion, INSTAGRAM_SCOPES, INSTAGRAM_WEBHOOK_FIELDS, META_LOGIN_SCOPES, MetaApi, metaLoginScopes } from "../social/meta-api";
import { SocialRuleError } from "../social/platform";
import {
  GRAPH_IG_COMMENTS,
  GRAPH_IG_CONVERSATION_MESSAGES,
  GRAPH_IG_CONVERSATIONS,
  GRAPH_MEDIA,
  IG_PAGE_ID,
  IG_USER_ID,
  IGSID,
  LINKED_IG,
  MEDIA_ID,
} from "./fixtures/instagram";

const TOKEN = "EAAB-page-token-for-ig-tests";
const NOW = Date.parse("2026-12-05T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

/** A fake Graph API answering by "METHOD path"; records every call. */
function fakeFetch(routes: Record<string, unknown | ((body: any) => unknown)> = {}) {
  const calls: { url: string; method: string; path: string; headers: Record<string, string>; body: any }[] = [];
  let n = 0;
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    const path = u.pathname.replace(/^\/v\d+\.\d+\//, "");
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: String(url), method, path, headers: (init?.headers ?? {}) as Record<string, string>, body });
    const route = routes[`${method} ${path}`];
    const json =
      typeof route === "function"
        ? route(body)
        : (route ??
          (method === "POST" && path.endsWith("/messages")
            ? { recipient_id: IGSID, message_id: `aWdfsent-${++n}` }
            : method === "POST" && path.endsWith("/replies")
              ? { id: `1786000000000${++n}` }
              : method === "POST" || method === "DELETE"
                ? { success: true }
                : { error: { message: "Unsupported", code: 100 } }));
    return new Response(JSON.stringify(json), { status: (json as { error?: unknown }).error ? 400 : 200 });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const ctx = () => ({ account: { externalId: IG_USER_ID, displayName: "@bugmole" } as never, credentials: { pageId: IG_PAGE_ID, pageAccessToken: TOKEN }, saveCredentials: vi.fn() });
const row = (kind: string, payload: Record<string, unknown>) => ({ id: "6b0e6a52-3f0e-4a8e-9a63-5c2f0f9c1d22", kind, payload }) as never;
const dmThread = (lastInboundAt: string | null) => ({ threadKey: `${IG_USER_ID}:${IGSID}`, authorExternalId: IGSID, postId: null, lastInboundAt });
const commentThread = { threadKey: "17860000000000001", authorExternalId: "17841400000000099", authorName: "@jane.trinh", postId: MEDIA_ID };
const adapter = (fetchImpl: typeof fetch) => new InstagramAdapter(fetchImpl, () => NOW);

const noTokenInUrl = (calls: { url: string; headers: Record<string, string> }[]) => {
  for (const c of calls) {
    expect(c.url).not.toContain(TOKEN);
    expect(c.url).not.toContain("access_token");
    expect(c.headers.authorization).toBe(`Bearer ${TOKEN}`);
  }
};

afterEach(() => {
  setSocialTrackerForTests(undefined);
  delete process.env.META_INSTAGRAM;
});

describe("InstagramAdapter: comments", () => {
  it("replies with POST /{comment-id}/replies, the token in the header only", async () => {
    const { fetchImpl, calls } = fakeFetch({ "POST 17860000000000001/replies": { id: "17860000000000077" } });
    const result = await adapter(fetchImpl).perform(ctx(), row("reply", { targetId: "17860000000000001", text: "Yes, green is in!" }), commentThread);
    expect(result).toEqual({ platformId: "17860000000000077" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "POST", path: "17860000000000001/replies", body: { message: "Yes, green is in!" } });
    expect(calls[0]!.url).toBe(`https://graph.facebook.com/${graphVersion()}/17860000000000001/replies`);
    noTokenInUrl(calls);
  });

  it("hides with hide=true (and shows again with false), deletes with DELETE", async () => {
    const { fetchImpl, calls } = fakeFetch();
    await adapter(fetchImpl).perform(ctx(), row("hide", { targetId: "17860000000000002", hidden: true }), commentThread);
    await adapter(fetchImpl).perform(ctx(), row("hide", { targetId: "17860000000000002", hidden: false }), commentThread);
    await adapter(fetchImpl).perform(ctx(), row("delete", { targetId: "17860000000000002" }), commentThread);
    expect(calls.map((c) => [c.method, c.path, c.body])).toEqual([
      ["POST", "17860000000000002", { hide: true }],
      ["POST", "17860000000000002", { hide: false }],
      ["DELETE", "17860000000000002", undefined],
    ]);
    noTokenInUrl(calls);
  });

  it("has no like (the API can't like IG comments) and refuses one", async () => {
    const ig = adapter(fakeFetch().fetchImpl);
    expect(ig.actions).not.toContain("like");
    expect(ig.actions).not.toContain("comment");
    await expect(ig.perform(ctx(), row("like", { targetId: "1" }), commentThread)).rejects.toMatchObject({ kind: "invalid" });
  });

  it("refuses an image-only reply and an over-long one", async () => {
    const { fetchImpl, calls } = fakeFetch();
    await expect(adapter(fetchImpl).perform(ctx(), row("reply", { targetId: "1", imageUrl: "https://x/y.jpg" }), commentThread)).rejects.toMatchObject({ kind: "invalid" });
    await expect(adapter(fetchImpl).perform(ctx(), row("reply", { targetId: "1", text: "a".repeat(2201) }), commentThread)).rejects.toBeInstanceOf(SocialRuleError);
    expect(calls).toHaveLength(0);
  });
});

describe("InstagramAdapter: DMs (Send API on the linked Page)", () => {
  it("sends a standard reply within 24 h through the Page, to the IGSID, without metadata", async () => {
    const { fetchImpl, calls } = fakeFetch();
    const result = await adapter(fetchImpl).perform(ctx(), row("dm", { targetId: "x", text: "Size M and L." }), dmThread(hoursAgo(3)));
    expect(result).toEqual({ platformId: "aWdfsent-1" });
    expect(calls[0]!.url).toBe(`https://graph.facebook.com/${graphVersion()}/${IG_PAGE_ID}/messages`);
    expect(calls[0]!.body).toEqual({ recipient: { id: IGSID }, messaging_type: "RESPONSE", message: { text: "Size M and L." } });
    noTokenInUrl(calls);
  });

  it("tags it HUMAN_AGENT from 24 h to 7 days, and refuses after 7 days without calling Meta", async () => {
    const { fetchImpl, calls } = fakeFetch();
    await adapter(fetchImpl).perform(ctx(), row("dm", { targetId: "x", text: "Following up", tag: "HUMAN_AGENT" }), dmThread(hoursAgo(30)));
    expect(calls[0]!.body).toMatchObject({ messaging_type: "MESSAGE_TAG", tag: "HUMAN_AGENT" });
    const err = await adapter(fetchImpl).perform(ctx(), row("dm", { targetId: "x", text: "Too late" }), dmThread(hoursAgo(24 * 7 + 1))).catch((e) => e);
    expect(err).toBeInstanceOf(SocialRuleError);
    expect(calls).toHaveLength(1);
  });

  it("sends an image then the words as two messages", async () => {
    const { fetchImpl, calls } = fakeFetch();
    const result = await adapter(fetchImpl).perform(ctx(), row("dm", { targetId: "x", text: "Here", imageUrl: "https://cdn.example.com/g.jpg" }), dmThread(hoursAgo(1)));
    expect(calls.map((c) => c.body.message)).toEqual([{ attachment: { type: "image", payload: { url: "https://cdn.example.com/g.jpg" } } }, { text: "Here" }]);
    expect(result.platformId).toBe("aWdfsent-2");
  });

  it("refuses a DM over 1000 bytes of UTF-8 before calling Meta", async () => {
    const { fetchImpl, calls } = fakeFetch();
    // 400 Vietnamese characters of 3 bytes each: 1200 bytes.
    await expect(adapter(fetchImpl).perform(ctx(), row("dm", { targetId: "x", text: "ộ".repeat(400) }), dmThread(hoursAgo(1)))).rejects.toThrow(/1000 bytes/);
    expect(calls).toHaveLength(0);
    expect(() => checkIgText("dm", "a".repeat(1000))).not.toThrow();
    expect(() => checkIgText("private_reply", "a".repeat(1001))).toThrow(SocialRuleError);
  });

  it("sends a private reply to the comment and files it in the commenter's DM thread on the same account", async () => {
    const { fetchImpl, calls } = fakeFetch();
    const result = await adapter(fetchImpl).perform(ctx(), row("private_reply", { targetId: "17860000000000001", text: "DM'd you the sizes" }), commentThread);
    expect(calls[0]).toMatchObject({ method: "POST", path: `${IG_PAGE_ID}/messages`, body: { recipient: { comment_id: "17860000000000001" }, message: { text: "DM'd you the sizes" } } });
    noTokenInUrl(calls);
    expect(result.filed).toMatchObject({
      platform: "instagram",
      kind: "dm",
      accountExternalId: IG_USER_ID,
      threadKey: `${IG_USER_ID}:${IGSID}`,
      fromAccount: true,
      counterpartId: IGSID,
      counterpartName: "@jane.trinh",
    });
  });
});

describe("InstagramAdapter.poll", () => {
  it("reads recent media's comments since the cursor (skipping media with none) and recent IG conversations", async () => {
    const { fetchImpl, calls } = fakeFetch({
      [`GET ${IG_USER_ID}/media`]: GRAPH_MEDIA,
      [`GET ${MEDIA_ID}/comments`]: GRAPH_IG_COMMENTS,
      [`GET ${IG_PAGE_ID}/conversations`]: GRAPH_IG_CONVERSATIONS,
      [`GET ${GRAPH_IG_CONVERSATIONS.data[0]!.id}`]: GRAPH_IG_CONVERSATION_MESSAGES,
    });
    const items = await adapter(fetchImpl).poll(ctx(), new Date("2026-12-05T07:00:00Z"));
    expect(items.map((i) => [i.kind, i.messageId, i.fromAccount])).toEqual([
      ["comment", "17860000000000001", false],
      ["comment", "17860000000000002", false],
      ["comment", "17860000000000003", true],
      ["dm", "aWdfZAG1faXRlbToxOklHTWVzc2FnZAUlEOjk=", true],
      ["dm", GRAPH_IG_CONVERSATION_MESSAGES.messages.data[1]!.id, false],
    ]);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([`GET ${IG_USER_ID}/media`, `GET ${MEDIA_ID}/comments`, `GET ${IG_PAGE_ID}/conversations`, `GET ${GRAPH_IG_CONVERSATIONS.data[0]!.id}`]);
    expect(new URL(calls[2]!.url).searchParams.get("platform")).toBe("instagram");
    noTokenInUrl(calls);
  });

  it("still reconciles comments when DMs are refused, but fails on an auth error or when both halves fail", async () => {
    const dmsRefused = fakeFetch({
      [`GET ${IG_USER_ID}/media`]: { data: [GRAPH_MEDIA.data[0]] },
      [`GET ${MEDIA_ID}/comments`]: GRAPH_IG_COMMENTS,
      [`GET ${IG_PAGE_ID}/conversations`]: { error: { message: "No permission", code: 200 } },
    });
    expect(await adapter(dmsRefused.fetchImpl).poll(ctx(), new Date("2026-12-05T07:00:00Z"))).toHaveLength(3);

    const auth = fakeFetch({ [`GET ${IG_USER_ID}/media`]: { error: { message: "Session expired", code: 190 } } });
    await expect(adapter(auth.fetchImpl).poll(ctx(), new Date())).rejects.toMatchObject({ kind: "auth" });

    const both = fakeFetch({ [`GET ${IG_USER_ID}/media`]: { error: { message: "Oops", code: 2 } }, [`GET ${IG_PAGE_ID}/conversations`]: { error: { message: "Oops", code: 2 } } });
    await expect(adapter(both.fetchImpl).poll(ctx(), new Date())).rejects.toMatchObject({ kind: "transient" });
  });
});

describe("connecting Instagram", () => {
  it("finds the IG account linked to a Page", async () => {
    const { fetchImpl, calls } = fakeFetch({ [`GET ${IG_PAGE_ID}`]: LINKED_IG });
    expect(await new MetaApi(TOKEN, "instagram", fetchImpl).linkedInstagram(IG_PAGE_ID)).toEqual(LINKED_IG.instagram_business_account);
    expect(new URL(calls[0]!.url).searchParams.get("fields")).toBe("instagram_business_account{id,username,name}");
    const none = fakeFetch({ [`GET ${IG_PAGE_ID}`]: { id: IG_PAGE_ID } });
    expect(await new MetaApi(TOKEN, "instagram", none.fetchImpl).linkedInstagram(IG_PAGE_ID)).toBeNull();
  });

  it("asks for the Instagram scopes only when META_INSTAGRAM is on", () => {
    expect(metaLoginScopes()).toEqual(META_LOGIN_SCOPES);
    process.env.META_INSTAGRAM = "1";
    expect(metaLoginScopes()).toEqual([...META_LOGIN_SCOPES, "instagram_basic", "instagram_manage_comments", "instagram_manage_messages"]);
    expect(INSTAGRAM_SCOPES).toEqual(["instagram_basic", "instagram_manage_comments", "instagram_manage_messages"]);
    // The dependencies the reference lists are already in the Page login.
    expect(META_LOGIN_SCOPES).toEqual(expect.arrayContaining(["pages_show_list", "pages_read_engagement", "pages_manage_metadata", "pages_messaging"]));
    expect(INSTAGRAM_WEBHOOK_FIELDS).toEqual(["comments", "messages"]);
  });
});

describe("Instagram and Argus", () => {
  it("records every Instagram call as instagram: replies, hides, sends, polls and failures", async () => {
    const tracker = createLinkTracker({ fetch: vi.fn() } as never, { service: "missive" });
    setSocialTrackerForTests(tracker);
    const { fetchImpl } = fakeFetch({
      "POST 17860000000000009/replies": { error: { message: "Too many", code: 4 } },
      [`GET ${IG_USER_ID}/media`]: { data: [] },
      [`GET ${IG_PAGE_ID}/conversations`]: { data: [] },
    });
    const ig = adapter(fetchImpl);
    await ig.perform(ctx(), row("reply", { targetId: "17860000000000001", text: "ok" }), commentThread);
    await ig.perform(ctx(), row("hide", { targetId: "17860000000000001", hidden: true }), commentThread);
    await ig.perform(ctx(), row("dm", { targetId: "x", text: "hi" }), dmThread(hoursAgo(1)));
    await ig.perform(ctx(), row("reply", { targetId: "17860000000000009", text: "fail" }), commentThread).catch(() => undefined);
    await ig.poll(ctx(), new Date());
    const windows = tracker.pending();
    expect(windows).toHaveLength(1);
    expect(windows[0]).toMatchObject({ target: "instagram", ok: 5, failed: 1, failures: { rate_limited: 1 } });
  });
});
