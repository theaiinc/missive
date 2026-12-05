import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLinkTracker } from "@theaiinc/argus-sdk";
import { setSocialTrackerForTests } from "../social/argus";
import { outcomeOf, SocialRuleError, type AdapterContext } from "../social/platform";
import { checkTtText, TikTokAdapter, TT_WEBHOOK_EVERY_MS, type TikTokCredentials } from "../social/tiktok.adapter";
import { classifyTikTokError, exchangeTikTokCode, parseTikTokJson, tiktokAuthUrl, tiktokOAuthConfig, tiktokScopes, tiktokWebhookConfig } from "../social/tiktok-api";
import { normalizeTtComment, normalizeTtWebhook, parseTikTokEvent, TikTokEventError, tiktokEventKey } from "../social/tiktok-normalize";
import {
  BUSINESS,
  C1,
  C2,
  C3,
  C4_NEW,
  COMMENT_C1,
  COMMENT_C2,
  COMMENTS,
  CREATED,
  FAN,
  FAN_2,
  NO_PERMISSION,
  NOW,
  R1A,
  R1B_OURS,
  RATE_LIMITED,
  REFRESH_EXPIRED,
  REPLIES,
  REPLY_R1B,
  SERVER_ERROR,
  TOKEN_INVALID,
  TOKENS,
  USERNAME,
  VIDEO_1,
  VIDEO_2,
  VIDEO_OLD,
  VIDEOS,
  webhook,
} from "./fixtures/tiktok";

const ACCESS = "act.tiktok-access-for-unit-tests";
const FRESH = "act.refreshed-tiktok-access-token";
const REFRESH = "rft.tiktok-refresh-for-unit-tests";
const ROTATED = "rft.rotated-tiktok-refresh-token";
const SECRET = "tiktok-app-secret-not-real";
const HOUR = 3_600_000;
const DAY = 86_400_000;

type Call = { url: string; method: string; path: string; params: Record<string, string>; headers: Record<string, string>; body: Record<string, unknown> | undefined };

/**
 * A fake TikTok API for Business: answers by "METHOD path" (path after
 * /open_api/v1.3/, without the trailing slash), with defaults for the
 * fixtures; records every call. Answers are HTTP 200 with `code`, like TikTok.
 */
function fakeTikTok(routes: Record<string, unknown | ((call: Call) => unknown)> = {}) {
  const calls: Call[] = [];
  let n = 0;
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = u.pathname.replace(/^\/open_api\/v1\.3\//, "").replace(/\/$/, "");
    const call: Call = { url: String(input), method, path, params: Object.fromEntries(u.searchParams), headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    const route = routes[`${method} ${path}`];
    let json: any = typeof route === "function" ? route(call) : route;
    if (json === undefined) {
      if (path === "tt_user/oauth2/token" || path === "tt_user/oauth2/refresh_token") json = { ...TOKENS, data: { ...TOKENS.data, access_token: FRESH, refresh_token: ROTATED, refresh_token_expires_in: 30_000_000 } };
      else if (path === "business/get") json = { code: 0, data: { username: USERNAME, display_name: "Bugmole" } };
      else if (path === "business/video/list") json = VIDEOS;
      else if (path === "business/comment/list") json = COMMENTS[call.params.video_id!] ?? { code: 0, data: { comments: [], has_more: false } };
      else if (path === "business/comment/reply/list") json = REPLIES[call.params.comment_id!] ?? { code: 0, data: { comments: [], has_more: false } };
      else if (path === "business/comment/reply/create" || path === "business/comment/create") json = CREATED(`79000000000000000${++n}`);
      else json = { code: 0, message: "OK", data: {} };
    }
    if (json && typeof json === "object" && "__status" in json) return new Response(JSON.stringify(json.body), { status: json.__status });
    // Answer like TikTok: the ids of the fixtures are strings already; re-serialize as is.
    return new Response(JSON.stringify(json), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls, of: (method: string, path: string) => calls.filter((c) => c.method === method && c.path === path) };
}

/** An adapter context with in-memory state and credentials. */
function ctx(creds: Partial<TikTokCredentials> = {}, account: { state?: Record<string, unknown>; subscribedAt?: string | null } = {}) {
  const box = { state: { username: USERNAME, ...(account.state ?? {}) } as Record<string, unknown>, saved: [] as TikTokCredentials[] };
  const c: AdapterContext = {
    account: { id: "acc-tt-1", platform: "tiktok", externalId: BUSINESS, displayName: "@bugmole", state: box.state, webhookExpiresAt: null, subscribedAt: account.subscribedAt ?? null } as never,
    credentials: { businessId: BUSINESS, accessToken: ACCESS, expiresAt: NOW + 20 * HOUR, refreshToken: REFRESH, refreshTokenExpiresAt: NOW + 300 * DAY, ...creds },
    saveCredentials: vi.fn(async (next) => void box.saved.push(next as TikTokCredentials)),
    updateState: vi.fn(async (update) => {
      const patch = update(box.state);
      if (patch) box.state = { ...box.state, ...patch };
      return box.state;
    }),
    setWebhookExpiry: vi.fn(async () => undefined),
  };
  return Object.assign(c, { box });
}

const row = (kind: string, payload: Record<string, unknown>) => ({ id: "7c1e6a52-3f0e-4a8e-9a63-5c2f0f9c1d33", kind, payload }) as never;
const thread = { threadKey: C1, authorExternalId: FAN, postId: VIDEO_1 };
const adapter = (fetchImpl: typeof fetch, now = NOW) => new TikTokAdapter(fetchImpl, () => now);

/** No token or secret ever goes in a URL. */
const secretsStayOut = (calls: Call[]) => {
  for (const c of calls) {
    for (const secret of [ACCESS, FRESH, REFRESH, ROTATED, SECRET]) expect(c.url).not.toContain(secret);
    expect(c.url).not.toMatch(/access_token|refresh_token=|secret=/);
  }
};

beforeEach(() => {
  process.env.TIKTOK_APP_ID = "7350000000000000001";
  process.env.TIKTOK_APP_SECRET = SECRET;
  process.env.TIKTOK_WEBHOOK_URL = "https://missive.example.com/hooks/social/tiktok";
  process.env.APP_URL = "https://missive.example.com";
});

afterEach(() => {
  setSocialTrackerForTests(undefined);
  for (const k of ["TIKTOK_APP_ID", "TIKTOK_APP_SECRET", "TIKTOK_WEBHOOK_URL", "TIKTOK_REDIRECT_URI", "TIKTOK_AUTH_URL", "TIKTOK_SCOPES"]) delete process.env[k];
});

describe("TikTok normalizer", () => {
  it("files a top-level comment as its own thread, under the account's video, with the commenter's name and image", () => {
    const item = normalizeTtComment(BUSINESS, COMMENT_C2, { id: VIDEO_1, url: "https://www.tiktok.com/@bugmole/video/1", caption: "Bugmole 2.0 is out" });
    expect(item).toEqual({
      platform: "tiktok",
      kind: "comment",
      accountExternalId: BUSINESS,
      threadKey: C2,
      messageId: C2,
      parentId: undefined,
      postId: VIDEO_1,
      postUrl: "https://www.tiktok.com/@bugmole/video/1",
      postExcerpt: "Bugmole 2.0 is out",
      authorId: FAN_2,
      authorName: "Fan Two",
      fromAccount: false,
      text: "Love it",
      at: new Date(NOW - 20 * 60_000).toISOString().replace(/\.\d{3}Z$/, ".000Z"),
      attachments: [{ type: "image", url: "https://p16.tiktokcdn.com/sticker.webp" }],
    });
  });

  it("threads a reply under its top-level comment, and marks the account's own as ours", () => {
    expect(normalizeTtComment(BUSINESS, REPLY_R1B)).toMatchObject({ threadKey: C1, messageId: R1B_OURS, parentId: C1, fromAccount: true, authorName: "Bugmole" });
    expect(normalizeTtComment(BUSINESS, { ...COMMENT_C1, create_time: "soon" })).toBeNull();
    expect(normalizeTtComment(BUSINESS, { ...COMMENT_C1, comment_id: "abc" })).toBeNull();
  });

  it("parses the webhook's content string with its 64-bit ids exact (JSON.parse alone would round them)", () => {
    const body = webhook({ parentId: C1, commentId: R1A });
    expect(String(JSON.parse(body.content).comment_id)).not.toBe(R1A);
    const e = parseTikTokEvent(body);
    expect(e).toMatchObject({ event: "comment.update", userOpenId: BUSINESS, content: { comment_id: R1A, video_id: VIDEO_1, parent_comment_id: C1, comment_type: "reply", comment_action: "insert", unique_identifier: FAN_2 } });
    expect(parseTikTokJson('{"item_id": 7203946942097902849, "likes": 12345678901234567}')).toEqual({ item_id: VIDEO_1, likes: 12345678901234567 });
  });

  it("turns comment.update actions into changes: insert, delete, hidden, friends-only (hidden), public again", () => {
    const content = (action: string, parentId?: string) => parseTikTokEvent(webhook({ action, parentId })).content!;
    expect(normalizeTtWebhook(BUSINESS, content("insert"))).toMatchObject({ type: "upsert", item: { threadKey: C4_NEW, messageId: C4_NEW, postId: VIDEO_1, authorId: FAN_2, text: "Where can I download it?", fromAccount: false } });
    expect(normalizeTtWebhook(BUSINESS, content("insert", C1))).toMatchObject({ type: "upsert", item: { threadKey: C1, parentId: C1 } });
    expect(normalizeTtWebhook(BUSINESS, content("delete"))).toEqual({ type: "remove", platform: "tiktok", accountExternalId: BUSINESS, messageId: C4_NEW });
    expect(normalizeTtWebhook(BUSINESS, content("set_to_hidden"))).toMatchObject({ type: "hidden", hidden: true });
    expect(normalizeTtWebhook(BUSINESS, content("set_to_friends_only"))).toMatchObject({ type: "hidden", hidden: true });
    expect(normalizeTtWebhook(BUSINESS, content("set_to_public"))).toMatchObject({ type: "hidden", hidden: false });
    expect(normalizeTtWebhook(BUSINESS, content("something_new"))).toBeNull();
  });

  it("dedupes on comment + action + time, and validates bodies", () => {
    expect(tiktokEventKey(parseTikTokEvent(webhook()))).toBe(tiktokEventKey(parseTikTokEvent(webhook())));
    expect(tiktokEventKey(parseTikTokEvent(webhook()))).not.toBe(tiktokEventKey(parseTikTokEvent(webhook({ action: "delete" }))));
    expect(parseTikTokEvent({ event: "video.publish", user_openid: BUSINESS })).toMatchObject({ content: null });
    expect(() => parseTikTokEvent([])).toThrow(TikTokEventError);
    expect(() => parseTikTokEvent({ ...webhook(), user_openid: "<x>" })).toThrow(TikTokEventError);
    expect(() => parseTikTokEvent({ ...webhook(), content: "{not json" })).toThrow(TikTokEventError);
    expect(() => parseTikTokEvent({ ...webhook(), content: { comment_id: 7247303576418566913, video_id: 1 } })).toThrow(/comment_id/);
    expect(parseTikTokEvent({ ...webhook(), content: { comment_id: C1, video_id: VIDEO_1, comment_action: "delete" } }).content).toMatchObject({ comment_id: C1 });
  });
});

describe("TikTok OAuth and configuration", () => {
  it("sends the account holder to TikTok's consent page with the comment scopes and a trailing-slash redirect", () => {
    const config = tiktokOAuthConfig()!;
    expect(config.redirectUri).toBe("https://missive.example.com/api/v1/social/tiktok/callback/");
    const u = new URL(tiktokAuthUrl(config, "state-1"));
    expect(u.origin + u.pathname).toBe("https://www.tiktok.com/v2/auth/authorize/");
    expect(Object.fromEntries(u.searchParams)).toEqual({
      client_key: "7350000000000000001",
      scope: "user.info.basic,video.list,comment.list,comment.list.manage",
      response_type: "code",
      redirect_uri: "https://missive.example.com/api/v1/social/tiktok/callback/",
      state: "state-1",
    });
    expect(u.toString()).not.toContain(SECRET);
  });

  it("takes the portal's own authorization URL, the scopes, the redirect and the webhook URL from the environment", () => {
    process.env.TIKTOK_AUTH_URL = "https://business-api.tiktok.com/portal/auth?app_id=7350000000000000001&redirect_uri=https%3A%2F%2Fx.example%2Fcb%2F";
    process.env.TIKTOK_SCOPES = "comment.list, comment.list.manage";
    process.env.TIKTOK_REDIRECT_URI = "https://inbox.example.com/tt/";
    const u = new URL(tiktokAuthUrl(tiktokOAuthConfig()!, "s2"));
    expect(u.searchParams.get("state")).toBe("s2");
    expect(u.searchParams.get("redirect_uri")).toBe("https://x.example/cb/");
    expect(tiktokScopes()).toEqual(["comment.list", "comment.list.manage"]);
    expect(tiktokOAuthConfig()!.redirectUri).toBe("https://inbox.example.com/tt/");
    expect(tiktokWebhookConfig()).toEqual({ url: "https://missive.example.com/hooks/social/tiktok" });
    process.env.TIKTOK_WEBHOOK_URL = "http://insecure.example/hook";
    expect(tiktokWebhookConfig()).toBeNull();
    delete process.env.TIKTOK_APP_SECRET;
    expect(tiktokOAuthConfig()).toBeNull();
  });

  it("classifies TikTok's return codes the way the outbox needs (HTTP is 200 even for errors)", () => {
    expect(classifyTikTokError(40105, "Access token is incorrect or has been revoked.")).toBe("auth");
    expect(classifyTikTokError(40104, "Access token is empty")).toBe("auth");
    expect(classifyTikTokError(40999, "The access_token has expired")).toBe("auth");
    expect(classifyTikTokError(40100, "Too many requests")).toBe("rate_limit");
    expect(classifyTikTokError(undefined, undefined, 429)).toBe("rate_limit");
    expect(classifyTikTokError(50000, "System error")).toBe("transient");
    expect(classifyTikTokError(undefined, undefined, 502)).toBe("transient");
    expect(classifyTikTokError(40001, "No permission")).toBe("policy");
    expect(classifyTikTokError(40002, "Invalid param: video_id")).toBe("invalid");
  });

  it("trades the auth_code with the app credentials in the JSON body (never the URL)", async () => {
    const tt = fakeTikTok();
    const tokens = await exchangeTikTokCode(tiktokOAuthConfig()!, "auth-code-1", tt.fetchImpl);
    expect(tokens).toMatchObject({ access_token: FRESH, open_id: BUSINESS });
    const call = tt.of("POST", "tt_user/oauth2/token")[0]!;
    expect(call.body).toEqual({ client_id: "7350000000000000001", client_secret: SECRET, grant_type: "authorization_code", auth_code: "auth-code-1", redirect_uri: "https://missive.example.com/api/v1/social/tiktok/callback/" });
    secretsStayOut(tt.calls);
    // A used or expired code is an auth failure.
    const refused = fakeTikTok({ "POST tt_user/oauth2/token": { code: 40002, message: "auth_code is invalid", data: {} } });
    expect(outcomeOf(await exchangeTikTokCode(tiktokOAuthConfig()!, "used", refused.fetchImpl).catch((e) => e)).kind).toBe("auth");
  });
});

describe("TikTokAdapter: actions", () => {
  it("replies under the top-level comment, on the thread's video, with the token in the Access-Token header only", async () => {
    const tt = fakeTikTok();
    const result = await adapter(tt.fetchImpl).perform(ctx(), row("reply", { targetId: C1, text: "Yes, Android 10 and up" }), thread);
    expect(result.platformId).toMatch(/^79\d+$/);
    const call = tt.of("POST", "business/comment/reply/create")[0]!;
    expect(call.url).toBe("https://business-api.tiktok.com/open_api/v1.3/business/comment/reply/create/");
    expect(call.headers["access-token"]).toBe(ACCESS);
    expect(call.headers["content-type"]).toBe("application/json");
    expect(call.body).toEqual({ business_id: BUSINESS, video_id: VIDEO_1, comment_id: C1, text: "Yes, Android 10 and up" });
    secretsStayOut(tt.calls);
  });

  it("comments on a video, hides and unhides, deletes and likes, each with its documented body", async () => {
    const tt = fakeTikTok();
    const a = adapter(tt.fetchImpl);
    await a.perform(ctx(), row("comment", { targetId: VIDEO_2, text: "Thanks all!" }), thread);
    await a.perform(ctx(), row("hide", { targetId: R1A, hidden: true }), thread);
    await a.perform(ctx(), row("hide", { targetId: R1A, hidden: false }), thread);
    await a.perform(ctx(), row("delete", { targetId: R1B_OURS }), thread);
    await a.perform(ctx(), row("like", { targetId: C1 }), thread);
    expect(tt.of("POST", "business/comment/create")[0]!.body).toEqual({ business_id: BUSINESS, video_id: VIDEO_2, text: "Thanks all!" });
    expect(tt.of("POST", "business/comment/hide").map((c) => c.body)).toEqual([
      { business_id: BUSINESS, video_id: VIDEO_1, comment_id: R1A, action: "HIDE" },
      { business_id: BUSINESS, video_id: VIDEO_1, comment_id: R1A, action: "UNHIDE" },
    ]);
    expect(tt.of("POST", "business/comment/delete")[0]!.body).toEqual({ business_id: BUSINESS, comment_id: R1B_OURS });
    expect(tt.of("POST", "business/comment/like")[0]!.body).toEqual({ business_id: BUSINESS, comment_id: C1, action: "LIKE" });
    secretsStayOut(tt.calls);
  });

  it("can't DM or private-reply (Business Messaging is a gated beta), and refuses empty or over-long text before calling", async () => {
    const tt = fakeTikTok();
    const a = adapter(tt.fetchImpl);
    expect(a.actions).toEqual(["reply", "comment", "hide", "delete", "like"]);
    expect(outcomeOf(await a.perform(ctx(), row("dm", { targetId: C1, text: "hi" }), thread).catch((e) => e)).kind).toBe("invalid");
    await expect(a.perform(ctx(), row("reply", { targetId: C1, text: "x".repeat(1201) }), thread)).rejects.toThrow(SocialRuleError);
    await expect(a.perform(ctx(), row("reply", { targetId: C1, text: "hi" }), { ...thread, postId: null })).rejects.toThrow(SocialRuleError);
    expect(() => checkTtText("  ")).toThrow(/Nothing to send/);
    expect(tt.calls).toHaveLength(0);
  });

  it("a rate limit is retried after a minute, no permission is blocked, a TikTok outage is transient", async () => {
    const limited = await adapter(fakeTikTok({ "POST business/comment/reply/create": RATE_LIMITED }).fetchImpl).perform(ctx(), row("reply", { targetId: C1, text: "hi" }), thread).catch((e) => e);
    expect(outcomeOf(limited)).toMatchObject({ kind: "rate_limit", code: "40100", retryAt: expect.any(Number) });
    const denied = await adapter(fakeTikTok({ "POST business/comment/delete": NO_PERMISSION }).fetchImpl).perform(ctx(), row("delete", { targetId: C1 }), thread).catch((e) => e);
    expect(outcomeOf(denied)).toMatchObject({ kind: "policy", code: "40001" });
    const down = await adapter(fakeTikTok({ "POST business/comment/like": SERVER_ERROR }).fetchImpl).perform(ctx(), row("like", { targetId: C1 }), thread).catch((e) => e);
    expect(outcomeOf(down).kind).toBe("transient");
    const http = await adapter(fakeTikTok({ "POST business/comment/like": { __status: 503, body: {} } }).fetchImpl).perform(ctx(), row("like", { targetId: C1 }), thread).catch((e) => e);
    expect(outcomeOf(http).kind).toBe("transient");
  });
});

describe("TikTokAdapter: tokens", () => {
  it("refreshes an expired access token first and saves the new access and refresh tokens (TikTok rotates it)", async () => {
    const tt = fakeTikTok();
    const c = ctx({ expiresAt: NOW - 1 });
    await adapter(tt.fetchImpl).perform(c, row("like", { targetId: C1 }), thread);
    const refresh = tt.of("POST", "tt_user/oauth2/refresh_token")[0]!;
    expect(refresh.body).toEqual({ client_id: "7350000000000000001", client_secret: SECRET, grant_type: "refresh_token", refresh_token: REFRESH });
    expect(c.box.saved).toEqual([{ businessId: BUSINESS, accessToken: FRESH, expiresAt: NOW + 86_400_000, refreshToken: ROTATED, refreshTokenExpiresAt: NOW + 30_000_000_000, scope: TOKENS.data.scope }]);
    expect(tt.of("POST", "business/comment/like")[0]!.headers["access-token"]).toBe(FRESH);
    secretsStayOut(tt.calls);
  });

  it("refreshes once and retries when TikTok says the token is invalid (40105)", async () => {
    let first = true;
    const tt = fakeTikTok({ "POST business/comment/like": () => (first ? ((first = false), TOKEN_INVALID) : { code: 0, data: {} }) });
    await adapter(tt.fetchImpl).perform(ctx(), row("like", { targetId: C1 }), thread);
    expect(tt.of("POST", "business/comment/like").map((c) => c.headers["access-token"])).toEqual([ACCESS, FRESH]);
    expect(tt.of("POST", "tt_user/oauth2/refresh_token")).toHaveLength(1);
  });

  it("without a refresh token, or with one TikTok refuses, the account needs a reconnect", async () => {
    const tt = fakeTikTok({ "POST business/comment/like": TOKEN_INVALID });
    expect(outcomeOf(await adapter(tt.fetchImpl).perform(ctx({ refreshToken: undefined }), row("like", { targetId: C1 }), thread).catch((e) => e)).kind).toBe("auth");
    const refused = fakeTikTok({ "POST tt_user/oauth2/refresh_token": REFRESH_EXPIRED });
    expect(outcomeOf(await adapter(refused.fetchImpl).perform(ctx({ expiresAt: 0 }), row("like", { targetId: C1 }), thread).catch((e) => e)).kind).toBe("auth");
    const lapsed = await adapter(fakeTikTok().fetchImpl).perform(ctx({ expiresAt: 0, refreshTokenExpiresAt: NOW - 1 }), row("like", { targetId: C1 }), thread).catch((e) => e);
    expect(outcomeOf(lapsed)).toMatchObject({ kind: "auth", message: expect.stringMatching(/every year/) });
  });

  it("maintain refreshes 2 hours before the day ends, records the grant's end, and asks for a reconnect once the year is up", async () => {
    const tt = fakeTikTok();
    const early = ctx({ expiresAt: NOW + 5 * HOUR });
    await adapter(tt.fetchImpl).maintain(early);
    expect(tt.of("POST", "tt_user/oauth2/refresh_token")).toHaveLength(0);
    expect(early.box.state.grantExpiresAt).toBe(new Date(NOW + 300 * DAY).toISOString());
    const due = ctx({ expiresAt: NOW + HOUR });
    await adapter(tt.fetchImpl).maintain(due);
    expect(tt.of("POST", "tt_user/oauth2/refresh_token")).toHaveLength(1);
    expect(due.box.saved[0]!.refreshToken).toBe(ROTATED);
    expect(outcomeOf(await adapter(tt.fetchImpl).maintain(ctx({ refreshTokenExpiresAt: NOW - 1 })).catch((e) => e)).kind).toBe("auth");
  });
});

describe("TikTokAdapter: the app's comment webhook (maintain)", () => {
  it("subscribes the app to COMMENT events at the webhook URL with the app credentials, no account token", async () => {
    const tt = fakeTikTok();
    const c = ctx();
    await adapter(tt.fetchImpl).maintain(c);
    const call = tt.of("POST", "business/webhook/update")[0]!;
    expect(call.body).toEqual({ app_id: "7350000000000000001", secret: SECRET, event_type: "COMMENT", callback_url: "https://missive.example.com/hooks/social/tiktok" });
    expect(call.headers["access-token"]).toBeUndefined();
    expect(c.box.state).toMatchObject({ subscriptionStatus: "active", subscriptionError: null, subscriptionUrl: "https://missive.example.com/hooks/social/tiktok" });
    expect(c.setWebhookExpiry).toHaveBeenCalledWith(new Date(NOW), null);
    secretsStayOut(tt.calls);
  });

  it("re-asserts it once a day, and at once when the URL changes", async () => {
    const tt = fakeTikTok();
    const state = { subscriptionStatus: "active", subscriptionUrl: "https://missive.example.com/hooks/social/tiktok", subscriptionCheckedAt: new Date(NOW - HOUR).toISOString() };
    await adapter(tt.fetchImpl).maintain(ctx({}, { state }));
    expect(tt.of("POST", "business/webhook/update")).toHaveLength(0);
    await adapter(tt.fetchImpl, NOW + TT_WEBHOOK_EVERY_MS).maintain(ctx({ expiresAt: NOW + TT_WEBHOOK_EVERY_MS + 20 * HOUR }, { state }));
    expect(tt.of("POST", "business/webhook/update")).toHaveLength(1);
    process.env.TIKTOK_WEBHOOK_URL = "https://inbox.example.com/hooks/social/tiktok";
    await adapter(tt.fetchImpl).maintain(ctx({}, { state }));
    expect(tt.of("POST", "business/webhook/update")).toHaveLength(2);
  });

  it("a refused subscription is recorded for Settings and doesn't stop polling; without TIKTOK_WEBHOOK_URL it says so", async () => {
    const refused = ctx();
    await adapter(fakeTikTok({ "POST business/webhook/update": NO_PERMISSION }).fetchImpl).maintain(refused);
    expect(refused.box.state).toMatchObject({ subscriptionStatus: "error", subscriptionError: expect.stringMatching(/No permission/) });
    delete process.env.TIKTOK_WEBHOOK_URL;
    const tt = fakeTikTok();
    const off = ctx();
    await adapter(tt.fetchImpl).maintain(off);
    expect(off.box.state.subscriptionStatus).toBe("not_configured");
    expect(tt.of("POST", "business/webhook/update")).toHaveLength(0);
  });
});

describe("TikTokAdapter: polling", () => {
  it("reads recent videos' comments since the cursor (newest first), with replies, skipping old videos", async () => {
    const tt = fakeTikTok();
    const items = await adapter(tt.fetchImpl).poll(ctx(), new Date(NOW - 60 * 60_000));
    expect(items.map((i) => i.messageId).sort()).toEqual([C1, C2, R1A, R1B_OURS].sort());
    expect(items.find((i) => i.messageId === R1B_OURS)).toMatchObject({ threadKey: C1, fromAccount: true });
    expect(items.find((i) => i.messageId === C1)).toMatchObject({ postId: VIDEO_1, postUrl: `https://www.tiktok.com/@bugmole/video/${VIDEO_1}`, postExcerpt: expect.stringContaining("Bugmole 2.0") });
    const listed = tt.of("GET", "business/comment/list");
    expect(listed.map((c) => c.params.video_id)).toEqual([VIDEO_1, VIDEO_2]);
    expect(listed[0]!.params).toMatchObject({ business_id: BUSINESS, sort_field: "create_time", sort_order: "desc", max_count: "30", status: "ALL" });
    expect(tt.of("GET", "business/video/list")[0]!.params).toMatchObject({ business_id: BUSINESS, fields: '["item_id","create_time","caption","share_url"]' });
    expect(listed.some((c) => c.params.video_id === VIDEO_OLD)).toBe(false);
    for (const c of tt.calls) expect(c.headers["access-token"]).toBe(ACCESS);
    secretsStayOut(tt.calls);
  });

  it("dedupes within a poll and re-reads a comment's replies only when its count changed", async () => {
    const tt = fakeTikTok();
    const a = adapter(tt.fetchImpl);
    await a.poll(ctx(), new Date(NOW - HOUR));
    await a.poll(ctx(), new Date(NOW - HOUR));
    expect(tt.of("GET", "business/comment/reply/list")).toHaveLength(1);
  });

  it("backfills deeper: older videos' comments since the cursor (C3 is 3 days old)", async () => {
    const tt = fakeTikTok();
    const items = await adapter(tt.fetchImpl).poll(ctx(), new Date(NOW - 14 * DAY));
    expect(items.map((i) => i.messageId)).toContain(C3);
    expect(tt.of("GET", "business/video/list")[0]!.params.max_count).toBe("20");
  });

  it("an expired grant fails the poll as auth (the account asks for a reconnect)", async () => {
    const tt = fakeTikTok({ "GET business/video/list": TOKEN_INVALID, "POST tt_user/oauth2/refresh_token": REFRESH_EXPIRED });
    expect(outcomeOf(await adapter(tt.fetchImpl).poll(ctx(), new Date(NOW - HOUR)).catch((e) => e)).kind).toBe("auth");
  });
});

describe("TikTok and Argus", () => {
  it("records every TikTok call as tiktok: replies, polls, token refreshes, the webhook subscription and failures", async () => {
    const tracker = createLinkTracker({ fetch: vi.fn() } as never, { service: "missive" });
    setSocialTrackerForTests(tracker);
    const tt = fakeTikTok({ "POST business/comment/reply/create": (call: Call) => (call.body!.text === "fail" ? RATE_LIMITED : undefined) });
    const a = adapter(tt.fetchImpl);
    await a.perform(ctx({ expiresAt: 0 }), row("reply", { targetId: C1, text: "ok" }), thread); // refresh + reply
    await a.perform(ctx(), row("reply", { targetId: C1, text: "fail" }), thread).catch(() => undefined); // rate limited (HTTP 200, code 40100)
    await a.maintain(ctx()); // webhook update
    const windows = tracker.pending();
    expect(windows).toHaveLength(1);
    expect(windows[0]).toMatchObject({ target: "tiktok", ok: 3, failed: 1, failures: { rate_limited: 1 } });
  });
});
