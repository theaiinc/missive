import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLinkTracker } from "@theaiinc/argus-sdk";
import { setSocialTrackerForTests } from "../social/argus";
import { outcomeOf, SocialRuleError, type AdapterContext } from "../social/platform";
import { checkYtText, YouTubeAdapter, type YouTubeCredentials } from "../social/youtube.adapter";
import { classifyGoogleError, GoogleApiError, YOUTUBE_SCOPE, youtubeAuthUrl, youtubeOAuthConfig } from "../social/youtube-api";
import { normalizeYtComment, normalizeYtThread } from "../social/youtube-normalize";
import { QuotaRefusedError } from "../social/youtube-quota";
import {
  CHANNEL_ID,
  CHANNELS_MINE,
  FAN_CHANNEL,
  INVALID_GRANT,
  QUOTA_EXCEEDED,
  REPLIES_2,
  REPLY_1A,
  REPLY_1B,
  THREAD_1,
  THREAD_2,
  THREAD_3,
  THREADS_PAGE_1,
  THREADS_PAGE_2,
  TOP_1,
  TOP_2,
  TOP_3,
  UNAUTHENTICATED,
  VIDEO_2,
  VIDEO_ID,
  VIDEOS,
} from "./fixtures/youtube";

const NOW = Date.parse("2026-12-05T09:00:00Z");
const ACCESS = "ya29.access-token-for-youtube-tests";
const FRESH = "ya29.refreshed-access-token";
const REFRESH = "1//refresh-token-for-youtube-tests";
const SECRET = "test-client-secret-not-real";

type Call = { url: string; method: string; path: string; query: URLSearchParams; headers: Record<string, string>; body: string | undefined };

/** A fake Google: answers by "METHOD path" (path after /youtube/v3/, or "token" / "revoke"); records every call. */
function fakeGoogle(routes: Record<string, unknown | ((call: Call) => unknown)> = {}) {
  const calls: Call[] = [];
  let n = 0;
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = u.host === "oauth2.googleapis.com" ? u.pathname.slice(1) : u.pathname.replace(/^\/youtube\/v3\//, "");
    const call: Call = { url: String(input), method, path, query: u.searchParams, headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body ? String(init.body) : undefined };
    calls.push(call);
    const route = routes[`${method} ${path}`];
    let json: any = typeof route === "function" ? route(call) : route;
    let status = 200;
    if (json && typeof json === "object" && "__status" in json) {
      status = json.__status;
      json = json.body;
    } else if (json === undefined) {
      if (method === "POST" && path === "comments") json = { kind: "youtube#comment", id: `${TOP_1}.sent${++n}`, snippet: { parentId: TOP_1 } };
      else if (method === "POST" && path === "commentThreads") json = { kind: "youtube#commentThread", id: `UgzNew${++n}`, snippet: { topLevelComment: { id: `UgzNew${n}` } } };
      else if (method === "POST" && path === "token") json = { access_token: FRESH, expires_in: 3599, scope: YOUTUBE_SCOPE, token_type: "Bearer" };
      else if (path === "comments/setModerationStatus" || method === "DELETE") return new Response(null, { status: 204 });
      else if (path === "videos") json = VIDEOS;
      else (json = { error: { code: 404, message: "Not found", errors: [{ reason: "notFound" }] } }), (status = 404);
    }
    if (json?.error && status === 200) status = json.error.code ?? 400;
    return new Response(JSON.stringify(json), { status });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls, api: (path: string) => calls.filter((c) => c.path === path) };
}

/** An adapter context with an in-memory account state (the quota meter's) and credentials. */
function ctx(creds: Partial<YouTubeCredentials> = {}, state: Record<string, unknown> = {}) {
  const box = { state: { ...state }, saved: [] as YouTubeCredentials[] };
  const c: AdapterContext = {
    account: { id: "acc-yt-1", platform: "youtube", externalId: CHANNEL_ID, displayName: "Bugmole" } as never,
    credentials: { channelId: CHANNEL_ID, accessToken: ACCESS, refreshToken: REFRESH, expiresAt: NOW + 3_600_000, ...creds },
    saveCredentials: vi.fn(async (next) => {
      box.saved.push(next as YouTubeCredentials);
    }),
    updateState: vi.fn(async (update) => {
      const patch = update(box.state);
      if (patch) box.state = { ...box.state, ...patch };
      return box.state;
    }),
  };
  return Object.assign(c, { box });
}

const row = (kind: string, payload: Record<string, unknown>) => ({ id: "7c1e6a52-3f0e-4a8e-9a63-5c2f0f9c1d22", kind, payload }) as never;
const thread = { threadKey: TOP_1, authorExternalId: FAN_CHANNEL, authorName: "@jane", postId: VIDEO_ID };
const adapter = (fetchImpl: typeof fetch, now = NOW) => new YouTubeAdapter(fetchImpl, () => now);

const noTokenInUrl = (calls: Call[]) => {
  for (const c of calls) {
    for (const secret of [ACCESS, FRESH, REFRESH, SECRET]) expect(c.url).not.toContain(secret);
    expect(c.url).not.toContain("access_token");
  }
};

beforeEach(() => {
  process.env.YOUTUBE_CLIENT_ID = "1234-youtube.apps.googleusercontent.com";
  process.env.YOUTUBE_CLIENT_SECRET = SECRET;
  process.env.APP_URL = "https://missive.example.com";
});

afterEach(() => {
  setSocialTrackerForTests(undefined);
  delete process.env.YOUTUBE_CLIENT_ID;
  delete process.env.YOUTUBE_CLIENT_SECRET;
  delete process.env.YOUTUBE_REDIRECT_URI;
});

describe("YouTube normalizer", () => {
  it("files a top-level comment as the thread's first message, under its video", () => {
    const item = normalizeYtComment(CHANNEL_ID, TOP_1, THREAD_1.snippet.topLevelComment, { id: VIDEO_ID, title: "The green one: first look\nMore" });
    expect(item).toEqual({
      platform: "youtube",
      kind: "comment",
      accountExternalId: CHANNEL_ID,
      threadKey: TOP_1,
      messageId: TOP_1,
      parentId: undefined,
      postId: VIDEO_ID,
      postUrl: `https://www.youtube.com/watch?v=${VIDEO_ID}`,
      postExcerpt: "The green one: first look",
      authorId: FAN_CHANNEL,
      authorName: "@jane",
      fromAccount: false,
      text: "When does the green one ship?",
      at: "2026-12-05T08:00:00.000Z",
      permalink: `https://www.youtube.com/watch?v=${VIDEO_ID}&lc=${TOP_1}`,
      attachments: [],
    });
  });

  it("threads replies under the top-level comment and marks the channel's own as ours", () => {
    const items = normalizeYtThread(CHANNEL_ID, THREAD_1 as never, new Date(0), "Video");
    expect(items.map((i) => [i.messageId, i.threadKey, i.parentId ?? null, i.fromAccount])).toEqual([
      [TOP_1, TOP_1, null, false],
      [REPLY_1B.id, TOP_1, TOP_1, true],
      [REPLY_1A.id, TOP_1, TOP_1, false],
    ]);
  });

  it("keeps only what's at or after the cursor, once each, and names a commenter with no channel", () => {
    const since = new Date("2026-12-05T08:15:00Z");
    expect(normalizeYtThread(CHANNEL_ID, THREAD_1 as never, since, undefined, [REPLY_1B as never]).map((i) => i.messageId)).toEqual([REPLY_1B.id]);
    const [old] = normalizeYtThread(CHANNEL_ID, THREAD_3 as never, new Date(0));
    expect(old).toMatchObject({ authorId: "name:Someone without a channel", authorName: "Someone without a channel", fromAccount: false });
  });

  it("skips a comment with no id or time", () => {
    expect(normalizeYtComment(CHANNEL_ID, TOP_1, { id: "x", snippet: {} }, {})).toBeNull();
  });
});

describe("Google OAuth for YouTube", () => {
  it("asks for youtube.force-ssl with offline access and a forced consent (so a refresh token comes back)", () => {
    const config = youtubeOAuthConfig()!;
    expect(config.redirectUri).toBe("https://missive.example.com/api/v1/social/youtube/callback");
    const u = new URL(youtubeAuthUrl(config, "st4te"));
    expect(u.origin + u.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(u.searchParams)).toEqual({
      client_id: "1234-youtube.apps.googleusercontent.com",
      redirect_uri: "https://missive.example.com/api/v1/social/youtube/callback",
      response_type: "code",
      scope: "https://www.googleapis.com/auth/youtube.force-ssl",
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "true",
      state: "st4te",
    });
    expect(u.toString()).not.toContain(SECRET);
    process.env.YOUTUBE_REDIRECT_URI = "https://api.example.com/yt/cb";
    expect(youtubeOAuthConfig()!.redirectUri).toBe("https://api.example.com/yt/cb");
    delete process.env.YOUTUBE_CLIENT_SECRET;
    expect(youtubeOAuthConfig()).toBeNull();
  });

  it("classifies Google errors the way the outbox needs", () => {
    expect(classifyGoogleError(401, "authError")).toBe("auth");
    expect(classifyGoogleError(403, "insufficientPermissions")).toBe("auth");
    expect(classifyGoogleError(403, "quotaExceeded")).toBe("rate_limit");
    expect(classifyGoogleError(403, "rateLimitExceeded")).toBe("rate_limit");
    expect(classifyGoogleError(429)).toBe("rate_limit");
    expect(classifyGoogleError(403, "forbidden")).toBe("policy");
    expect(classifyGoogleError(404, "commentNotFound")).toBe("policy");
    expect(classifyGoogleError(400, "commentTextTooLong")).toBe("invalid");
    expect(classifyGoogleError(503, "backendError")).toBe("transient");
    const e = new GoogleApiError("YouTube comments.insert: quota", 403, "quotaExceeded", "rate_limit");
    expect(e.status).toBe(429);
    expect(e.quotaExceeded).toBe(true);
    expect(outcomeOf(e)).toMatchObject({ kind: "rate_limit", code: "quotaExceeded" });
  });
});

describe("YouTubeAdapter: actions", () => {
  it("replies with comments.insert under the top-level comment, the token in the header only, and charges 50 units", async () => {
    const g = fakeGoogle();
    const c = ctx();
    const result = await adapter(g.fetchImpl).perform(c, row("reply", { targetId: TOP_1, text: "Next week!" }), thread);
    expect(result).toEqual({ platformId: `${TOP_1}.sent1` });
    expect(g.calls).toHaveLength(1);
    const call = g.calls[0]!;
    expect(call.url).toBe("https://www.googleapis.com/youtube/v3/comments?part=snippet");
    expect(call.method).toBe("POST");
    expect(JSON.parse(call.body!)).toEqual({ snippet: { parentId: TOP_1, textOriginal: "Next week!" } });
    expect(call.headers.authorization).toBe(`Bearer ${ACCESS}`);
    noTokenInUrl(g.calls);
    expect(c.box.state).toEqual({ quotaDay: "2026-12-05", quotaUsed: 50, quotaLimit: 10_000 });
  });

  it("comments on a video with commentThreads.insert", async () => {
    const g = fakeGoogle();
    const result = await adapter(g.fetchImpl).perform(ctx(), row("comment", { targetId: VIDEO_ID, text: "Pinned: sizes below" }), thread);
    expect(result.platformId).toMatch(/^UgzNew/);
    expect(g.calls[0]).toMatchObject({ method: "POST", path: "commentThreads" });
    expect(g.calls[0]!.query.get("part")).toBe("snippet");
    expect(JSON.parse(g.calls[0]!.body!)).toEqual({ snippet: { videoId: VIDEO_ID, topLevelComment: { snippet: { textOriginal: "Pinned: sizes below" } } } });
  });

  it("hides by holding for review, shows again by publishing", async () => {
    const g = fakeGoogle();
    const yt = adapter(g.fetchImpl);
    await yt.perform(ctx(), row("hide", { targetId: REPLY_1A.id, hidden: true }), thread);
    await yt.perform(ctx(), row("hide", { targetId: REPLY_1A.id, hidden: false }), thread);
    expect(g.calls.map((c) => [c.method, c.path, c.query.get("id"), c.query.get("moderationStatus"), c.body ?? null])).toEqual([
      ["POST", "comments/setModerationStatus", REPLY_1A.id, "heldForReview", null],
      ["POST", "comments/setModerationStatus", REPLY_1A.id, "published", null],
    ]);
    expect(g.calls.every((c) => !c.query.has("banAuthor"))).toBe(true);
  });

  it("deletes the channel's own comments, and rejects anyone else's (only the author can delete)", async () => {
    const g = fakeGoogle();
    const yt = adapter(g.fetchImpl);
    await yt.perform(ctx(), row("delete", { targetId: REPLY_1B.id, own: true }), thread);
    await yt.perform(ctx(), row("delete", { targetId: REPLY_1A.id }), thread);
    expect(g.calls.map((c) => [c.method, c.path, c.query.get("id"), c.query.get("moderationStatus")])).toEqual([
      ["DELETE", "comments", REPLY_1B.id, null],
      ["POST", "comments/setModerationStatus", REPLY_1A.id, "rejected"],
    ]);
  });

  it("can't like, DM or privately reply, and refuses empty or over-long text before calling", async () => {
    const g = fakeGoogle();
    const yt = adapter(g.fetchImpl);
    expect(yt.actions).toEqual(["reply", "comment", "hide", "delete"]);
    for (const kind of ["like", "dm", "private_reply"]) await expect(yt.perform(ctx(), row(kind, { targetId: TOP_1, text: "x" }), thread)).rejects.toMatchObject({ kind: "invalid" });
    await expect(yt.perform(ctx(), row("reply", { targetId: TOP_1, text: "x".repeat(10_001) }), thread)).rejects.toBeInstanceOf(SocialRuleError);
    expect(() => checkYtText("  ")).toThrow(/Nothing to send/);
    expect(() => checkYtText("ộ".repeat(10_000))).not.toThrow();
    expect(g.calls).toHaveLength(0);
  });
});

describe("YouTubeAdapter: tokens", () => {
  it("refreshes an expired access token first, saves it, and keeps the refresh token Google didn't resend", async () => {
    const g = fakeGoogle();
    const c = ctx({ expiresAt: NOW + 30_000 });
    await adapter(g.fetchImpl).perform(c, row("reply", { targetId: TOP_1, text: "hi" }), thread);
    expect(g.calls.map((x) => `${x.method} ${x.path}`)).toEqual(["POST token", "POST comments"]);
    const token = g.calls[0]!;
    expect(token.url).toBe("https://oauth2.googleapis.com/token");
    expect(token.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(token.body))).toEqual({
      grant_type: "refresh_token",
      refresh_token: REFRESH,
      client_id: "1234-youtube.apps.googleusercontent.com",
      client_secret: SECRET,
    });
    expect(g.calls[1]!.headers.authorization).toBe(`Bearer ${FRESH}`);
    expect(c.saveCredentials).toHaveBeenCalledTimes(1);
    expect(c.box.saved[0]).toEqual({ channelId: CHANNEL_ID, accessToken: FRESH, refreshToken: REFRESH, expiresAt: NOW + 3_599_000, scope: YOUTUBE_SCOPE });
    noTokenInUrl(g.calls);
  });

  it("refreshes once and retries when Google says the token is no good (401)", async () => {
    let first = true;
    const g = fakeGoogle({
      "POST comments": () => {
        if (first) {
          first = false;
          return { __status: 401, body: UNAUTHENTICATED };
        }
        return { id: `${TOP_1}.retry` };
      },
    });
    const c = ctx();
    expect(await adapter(g.fetchImpl).perform(c, row("reply", { targetId: TOP_1, text: "hi" }), thread)).toEqual({ platformId: `${TOP_1}.retry` });
    expect(g.calls.map((x) => `${x.method} ${x.path}`)).toEqual(["POST comments", "POST token", "POST comments"]);
    expect(g.calls[2]!.headers.authorization).toBe(`Bearer ${FRESH}`);
    // One logical call, charged once.
    expect(c.box.state.quotaUsed).toBe(50);
  });

  it("a refused refresh (invalid_grant) is an auth failure: the outbox blocks it and the account needs a reconnect", async () => {
    const g = fakeGoogle({ "POST token": { __status: 400, body: INVALID_GRANT } });
    const c = ctx({ expiresAt: NOW - 1 });
    const failure = await adapter(g.fetchImpl).perform(c, row("reply", { targetId: TOP_1, text: "hi" }), thread).catch((e) => e);
    expect(failure).toBeInstanceOf(GoogleApiError);
    expect(outcomeOf(failure)).toMatchObject({ ok: false, kind: "auth", code: "invalid_grant" });
    expect(failure.message).not.toContain(REFRESH);
    expect(c.saveCredentials).not.toHaveBeenCalled();
    expect(g.api("comments")).toHaveLength(0);
  });
});

describe("YouTubeAdapter: the quota", () => {
  it("refuses a call over the limit before making it", async () => {
    const g = fakeGoogle();
    const c = ctx({}, { quotaDay: "2026-12-05", quotaUsed: 9_980, quotaLimit: 10_000 });
    const failure = await adapter(g.fetchImpl).perform(c, row("reply", { targetId: TOP_1, text: "hi" }), thread).catch((e) => e);
    expect(failure).toBeInstanceOf(QuotaRefusedError);
    expect(outcomeOf(failure)).toMatchObject({ kind: "rate_limit", code: "quota", retryAt: Date.parse("2026-12-06T08:00:00Z") });
    expect(g.calls).toHaveLength(0);
    expect(c.box.state.quotaUsed).toBe(9_980);
  });

  it("defers the poll once only the reply reserve is left", async () => {
    const g = fakeGoogle();
    const c = ctx({}, { quotaDay: "2026-12-05", quotaUsed: 9_000, quotaLimit: 10_000 });
    await expect(adapter(g.fetchImpl).poll(c, new Date(NOW - 600_000))).rejects.toBeInstanceOf(QuotaRefusedError);
    expect(g.calls).toHaveLength(0);
  });

  it("on Google's 403 quotaExceeded, marks the day spent and backs off until Pacific midnight", async () => {
    const g = fakeGoogle({ "POST comments": { __status: 403, body: QUOTA_EXCEEDED } });
    const c = ctx({}, { quotaDay: "2026-12-05", quotaUsed: 120 });
    const failure = await adapter(g.fetchImpl).perform(c, row("reply", { targetId: TOP_1, text: "hi" }), thread).catch((e) => e);
    expect(outcomeOf(failure)).toMatchObject({ kind: "rate_limit", code: "quotaExceeded" });
    expect(c.box.state).toEqual({ quotaDay: "2026-12-05", quotaUsed: 10_000, quotaLimit: 10_000, quotaBlockedUntil: "2026-12-06T08:00:00.000Z" });
    // Nothing more goes to Google today, not even a reply.
    await expect(adapter(g.fetchImpl).perform(c, row("reply", { targetId: TOP_1, text: "again" }), thread)).rejects.toBeInstanceOf(QuotaRefusedError);
    expect(g.api("comments")).toHaveLength(1);
  });
});

describe("YouTubeAdapter: polling", () => {
  const routes = (extra: Record<string, unknown> = {}) => ({
    "GET commentThreads": (call: Call) => (call.query.get("pageToken") ? THREADS_PAGE_2 : THREADS_PAGE_1),
    "GET comments": REPLIES_2,
    "GET channels": CHANNELS_MINE,
    ...extra,
  });

  it("reads the channel's threads newest first since the cursor, with a busy thread's full replies and the videos' titles", async () => {
    const g = fakeGoogle(routes());
    const c = ctx();
    const since = new Date("2026-12-04T12:00:00Z");
    const items = await adapter(g.fetchImpl).poll(c, since);
    const threads = g.api("commentThreads");
    expect(Object.fromEntries(threads[0]!.query)).toEqual({ part: "snippet,replies", allThreadsRelatedToChannelId: CHANNEL_ID, order: "time", maxResults: "100", textFormat: "plainText" });
    // Page 1 already reached past the cursor (thread 2 began on Dec 4 09:00), so page 2 isn't read.
    expect(threads).toHaveLength(1);
    expect(Object.fromEntries(g.api("comments")[0]!.query)).toEqual({ part: "snippet", parentId: TOP_2, maxResults: "100", textFormat: "plainText" });
    expect(g.api("videos")[0]!.query.get("id")!.split(",").sort()).toEqual([VIDEO_ID, VIDEO_2].sort());
    expect(items.map((i) => i.messageId).sort()).toEqual([TOP_1, REPLY_1A.id, REPLY_1B.id, `${TOP_2}.reply2B`, `${TOP_2}.reply2C`].sort());
    expect(items.find((i) => i.messageId === `${TOP_2}.reply2C`)).toMatchObject({ threadKey: TOP_2, parentId: TOP_2, postId: VIDEO_2, postExcerpt: "Behind the scenes" });
    // 1 commentThreads + 1 comments + 1 videos.
    expect(c.box.state.quotaUsed).toBe(3);
    for (const call of g.calls) expect(call.headers.authorization).toBe(`Bearer ${ACCESS}`);
    noTokenInUrl(g.calls);
  });

  it("dedupes across a poll and re-reads a busy thread's replies only when its count changed", async () => {
    const g = fakeGoogle(routes());
    const yt = adapter(g.fetchImpl);
    const c = ctx();
    const first = await yt.poll(c, new Date("2026-12-04T12:00:00Z"));
    expect(new Set(first.map((i) => i.messageId)).size).toBe(first.length);
    await yt.poll(c, new Date("2026-12-04T12:00:00Z"));
    // Same reply count: no second comments.list; videos already known: no second videos.list.
    expect(g.api("comments")).toHaveLength(1);
    expect(g.api("videos")).toHaveLength(1);
  });

  it("backfills deeper (every page back to the cursor)", async () => {
    const g = fakeGoogle(routes());
    const items = await adapter(g.fetchImpl).poll(ctx(), new Date(NOW - 40 * 86_400_000));
    expect(g.api("commentThreads").map((c) => c.query.get("pageToken"))).toEqual([null, "QURTSl9pMk"]);
    expect(items.map((i) => i.messageId)).toContain(TOP_3);
  });

  it("still files comments when the video titles can't be read", async () => {
    const g = fakeGoogle(routes({ "GET videos": { __status: 500, body: { error: { code: 500, message: "backend", errors: [{ reason: "backendError" }] } } } }));
    const items = await adapter(g.fetchImpl).poll(ctx(), new Date("2026-12-05T07:00:00Z"));
    expect(items.find((i) => i.messageId === TOP_1)).toMatchObject({ postUrl: `https://www.youtube.com/watch?v=${VIDEO_ID}`, postExcerpt: undefined });
  });
});

describe("YouTube and Argus", () => {
  it("records every YouTube call as youtube: polls, replies, moderation, token refreshes and failures", async () => {
    const tracker = createLinkTracker({ fetch: vi.fn() } as never, { service: "missive" });
    setSocialTrackerForTests(tracker);
    const g = fakeGoogle({
      "GET commentThreads": THREADS_PAGE_2,
      "POST comments": (call: Call) => (JSON.parse(call.body!).snippet.textOriginal === "fail" ? { __status: 403, body: QUOTA_EXCEEDED } : { id: "UgzOk" }),
    });
    const yt = adapter(g.fetchImpl);
    await yt.perform(ctx({ expiresAt: 0 }), row("reply", { targetId: TOP_1, text: "ok" }), thread); // token + insert
    await yt.perform(ctx(), row("hide", { targetId: TOP_1, hidden: true }), thread); // setModerationStatus
    await yt.perform(ctx(), row("reply", { targetId: TOP_1, text: "fail" }), thread).catch(() => undefined); // quotaExceeded
    await yt.poll(ctx(), new Date(NOW - 600_000)); // commentThreads + videos
    const windows = tracker.pending();
    expect(windows).toHaveLength(1);
    expect(windows[0]).toMatchObject({ target: "youtube", ok: 5, failed: 1, failures: { rate_limited: 1 } });
  });
});
