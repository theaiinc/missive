import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLinkTracker } from "@theaiinc/argus-sdk";
import { setSocialTrackerForTests } from "../social/argus";
import { outcomeOf, SocialRuleError, type AdapterContext } from "../social/platform";
import { nextOutboxStep } from "../social/social-outbox";
import { checkLiText, LI_CHECK_EVERY_MS, LinkedInAdapter, type LinkedInCredentials } from "../social/linkedin.adapter";
import {
  classifyLinkedInError,
  LinkedInApi,
  linkedinAuthUrl,
  linkedinOAuthConfig,
  linkedinScopes,
  linkedinVersion,
  linkedinWebhookConfig,
  parseCommentUrn,
} from "../social/linkedin-api";
import { LinkedInEventError, normalizeLiComment, normalizeLiNotification, notificationComment, parseLinkedInEvent } from "../social/linkedin-normalize";
import {
  ACLS,
  ACTIVITY_1,
  ADMIN,
  C1,
  C2,
  C3,
  C4_NEW,
  COMMENT_C1,
  COMMENT_C3,
  COMMENTS,
  FAN,
  FAN_2,
  INVALID_GRANT,
  NOT_ADMIN,
  NOW,
  notification,
  ORG,
  ORGS,
  OTHER_ORG,
  POST_1,
  POST_2,
  POSTS,
  R1A,
  R1B,
  REPLY_R1B,
  THROTTLED,
  UNAUTHORIZED,
  WEBHOOK,
} from "./fixtures/linkedin";

const ACCESS = "AQV-linkedin-access-token-for-tests";
const FRESH = "AQV-refreshed-linkedin-access-token";
const REFRESH = "AQX-linkedin-refresh-token-for-tests";
const SECRET = "linkedin-client-secret-not-real";
const DAY = 86_400_000;

type Call = { url: string; method: string; path: string; query: string; headers: Record<string, string>; body: string | undefined };

/**
 * A fake LinkedIn: answers by "METHOD path" (path after /rest/, URL-decoded;
 * "token" for the OAuth token endpoint), with defaults for the fixtures; records every call.
 */
function fakeLinkedIn(routes: Record<string, unknown | ((call: Call) => unknown)> = {}) {
  const calls: Call[] = [];
  let n = 0;
  const subscriptions = new Map<string, { expiresAt: string; webhook: string }>();
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = u.host === "www.linkedin.com" ? u.pathname.split("/").pop()! : decodeURIComponent(u.pathname.replace(/^\/rest\//, ""));
    const call: Call = { url: String(input), method, path, query: u.search.slice(1), headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body ? String(init.body) : undefined };
    calls.push(call);
    const exact = routes[`${method} ${path}`] ?? routes[`${method} ${path.split("/")[0]}`];
    let json: any = typeof exact === "function" ? exact(call) : exact;
    let status = 200;
    const headers: Record<string, string> = {};
    if (json && typeof json === "object" && "__status" in json) {
      status = json.__status;
      Object.assign(headers, json.headers ?? {});
      json = json.body;
    } else if (json === undefined) {
      if (path === "accessToken") json = { access_token: FRESH, expires_in: 5_184_000, scope: "r_organization_social,w_organization_social,rw_organization_admin" };
      else if (path === "organizationAcls") json = ACLS;
      else if (path.startsWith("organizations/")) json = ORGS[path.split("/")[1]!] ?? { __missing: true };
      else if (path === "posts") json = POSTS;
      else if (method === "GET" && /^socialActions\/.+\/comments$/.test(path)) json = COMMENTS[path.slice("socialActions/".length, -"/comments".length)] ?? { elements: [] };
      else if (method === "POST" && /^socialActions\/.+\/comments$/.test(path)) {
        const body = JSON.parse(call.body!);
        const id = `79000000000000000${++n}`;
        const activity = parseCommentUrn(body.parentComment)?.parent ?? ACTIVITY_1;
        json = { id, commentUrn: `urn:li:comment:(${activity},${id})`, actor: body.actor, agent: ADMIN, object: body.object, message: body.message, created: { time: NOW } };
        status = 201;
        headers["x-restli-id"] = id;
      } else if (method === "DELETE") return new Response(null, { status: 204 });
      else if (path.startsWith("eventSubscriptions/")) {
        const key = path.slice("eventSubscriptions/".length);
        if (method === "PUT") {
          subscriptions.set(key, { expiresAt: String(NOW + 300 * DAY), webhook: JSON.parse(call.body!).webhook });
          return new Response(null, { status: 201 });
        }
        const sub = subscriptions.get(key);
        if (!sub) ((json = { status: 404, message: "Not found" }), (status = 404));
        else json = sub;
      }
      if (json?.__missing) ((json = { status: 404, message: "Not found" }), (status = 404));
    }
    if (json?.status && status === 200 && typeof json.status === "number" && json.status >= 400) status = json.status;
    if (json?.error && status === 200) status = 400;
    return new Response(status === 204 ? null : JSON.stringify(json), { status, headers });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls, subscriptions, api: (method: string, prefix: string) => calls.filter((c) => c.method === method && c.path.startsWith(prefix)) };
}

/** An adapter context with in-memory state, credentials and webhook expiry. */
function ctx(creds: Partial<LinkedInCredentials> = {}, account: { state?: Record<string, unknown>; webhookExpiresAt?: string | null; subscribedAt?: string | null } = {}) {
  const box = { state: { ...(account.state ?? {}) }, saved: [] as LinkedInCredentials[], expiry: [] as [Date | null, Date | null][] };
  const c: AdapterContext = {
    account: {
      id: "acc-li-1",
      platform: "linkedin",
      externalId: ORG,
      displayName: "Bugmole",
      state: box.state,
      webhookExpiresAt: account.webhookExpiresAt ?? null,
      subscribedAt: account.subscribedAt ?? null,
    } as never,
    credentials: { orgUrn: ORG, personUrn: ADMIN, accessToken: ACCESS, expiresAt: NOW + 50 * DAY, refreshToken: REFRESH, refreshTokenExpiresAt: NOW + 300 * DAY, ...creds },
    saveCredentials: vi.fn(async (next) => void box.saved.push(next as LinkedInCredentials)),
    updateState: vi.fn(async (update) => {
      const patch = update(box.state);
      if (patch) box.state = { ...box.state, ...patch };
      return box.state;
    }),
    setWebhookExpiry: vi.fn(async (subscribedAt, expiresAt) => void box.expiry.push([subscribedAt, expiresAt])),
  };
  return Object.assign(c, { box });
}

const row = (kind: string, payload: Record<string, unknown>) => ({ id: "7c1e6a52-3f0e-4a8e-9a63-5c2f0f9c1d22", kind, payload }) as never;
const thread = { threadKey: C1, authorExternalId: FAN, postId: POST_1 };
const adapter = (fetchImpl: typeof fetch, now = NOW) => new LinkedInAdapter(fetchImpl, () => now);

const secretsStayOut = (calls: Call[]) => {
  for (const c of calls) {
    for (const secret of [ACCESS, FRESH, REFRESH, SECRET]) expect(c.url).not.toContain(secret);
    expect(c.url).not.toContain("access_token");
  }
};

beforeEach(() => {
  process.env.LINKEDIN_CLIENT_ID = "86abcdefgh1234";
  process.env.LINKEDIN_CLIENT_SECRET = SECRET;
  process.env.LINKEDIN_APP_ID = "212345678";
  process.env.APP_URL = "https://missive.example.com";
});

afterEach(() => {
  setSocialTrackerForTests(undefined);
  for (const k of ["LINKEDIN_CLIENT_ID", "LINKEDIN_CLIENT_SECRET", "LINKEDIN_APP_ID", "LINKEDIN_API_VERSION", "LINKEDIN_SCOPES", "LINKEDIN_REDIRECT_URI", "LINKEDIN_WEBHOOK_URL"]) delete process.env[k];
});

describe("LinkedIn URNs and the normalizer", () => {
  it("parses comment URNs, including the webhook docs' short form, to one canonical URN", () => {
    expect(parseCommentUrn(C1)).toEqual({ urn: C1, parent: ACTIVITY_1, commentId: "7300000000000000201" });
    expect(parseCommentUrn("urn:li:comment:(activity:7300000000000000101, 7300000000000000201)")?.urn).toBe(C1);
    expect(parseCommentUrn("urn:li:share:1")).toBeNull();
    expect(parseCommentUrn(undefined)).toBeNull();
  });

  it("files a top-level comment as its own thread, under the organization's post", () => {
    expect(normalizeLiComment(ORG, COMMENT_C1, { urn: POST_1, text: "Bugmole 2.0 is out\nmore" })).toEqual({
      platform: "linkedin",
      kind: "comment",
      accountExternalId: ORG,
      threadKey: C1,
      messageId: C1,
      parentId: undefined,
      postId: POST_1,
      postUrl: `https://www.linkedin.com/feed/update/${POST_1}/`,
      postExcerpt: "Bugmole 2.0 is out",
      authorId: FAN,
      fromAccount: false,
      text: "Does it run on Linux?",
      at: new Date(COMMENT_C1.created.time).toISOString(),
      permalink: `https://www.linkedin.com/feed/update/${ACTIVITY_1}/?commentUrn=${encodeURIComponent(C1)}`,
      attachments: [],
    });
  });

  it("threads a nested reply under its top-level comment, and marks the organization's own as ours", () => {
    expect(normalizeLiComment(ORG, REPLY_R1B)).toMatchObject({ threadKey: C1, messageId: R1B, parentId: C1, authorId: ORG, fromAccount: true, text: "Yes, both." });
  });

  it("builds the URN from id and object when commentUrn is missing, and skips a comment with no time", () => {
    expect(normalizeLiComment(ORG, { id: "5", object: ACTIVITY_1, created: { time: NOW } })?.messageId).toBe(`urn:li:comment:(${ACTIVITY_1},5)`);
    expect(normalizeLiComment(ORG, { commentUrn: C1 })).toBeNull();
  });

  it("turns notifications into changes: a comment from its decorated copy, a delete into a removal, a like into nothing", () => {
    expect(notificationComment(notification())).toBe(C4_NEW);
    expect(normalizeLiNotification(ORG, notification())).toMatchObject({ type: "upsert", item: { messageId: C4_NEW, threadKey: C4_NEW, postId: POST_1, authorId: FAN, text: "Where can I download it?" } });
    expect(normalizeLiNotification(ORG, notification({ action: "COMMENT_DELETE" }))).toEqual({ type: "remove", platform: "linkedin", accountExternalId: ORG, messageId: C4_NEW });
    expect(normalizeLiNotification(ORG, notification({ action: "LIKE" }))).toBeNull();
    expect(normalizeLiNotification(ORG, notification({ action: "SHARE_MENTION" }))).toBeNull();
  });

  it("validates a webhook body", () => {
    expect(parseLinkedInEvent(WEBHOOK).notifications).toHaveLength(2);
    expect(() => parseLinkedInEvent({ type: "OTHER", notifications: [] })).toThrow(LinkedInEventError);
    expect(() => parseLinkedInEvent({ ...WEBHOOK, notifications: [{ ...notification(), organizationalEntity: "urn:li:person:x" }] })).toThrow(/organizationalEntity/);
    expect(() => parseLinkedInEvent({ ...WEBHOOK, notifications: [{ ...notification(), notificationId: { x: 1 } }] })).toThrow(/notificationId/);
    expect(() => parseLinkedInEvent([])).toThrow(LinkedInEventError);
  });
});

describe("LinkedIn OAuth and configuration", () => {
  it("asks for the Community Management scopes on LinkedIn's consent screen", () => {
    const u = new URL(linkedinAuthUrl(linkedinOAuthConfig()!, "st4te"));
    expect(u.origin + u.pathname).toBe("https://www.linkedin.com/oauth/v2/authorization");
    expect(Object.fromEntries(u.searchParams)).toEqual({
      response_type: "code",
      client_id: "86abcdefgh1234",
      redirect_uri: "https://missive.example.com/api/v1/social/linkedin/callback",
      state: "st4te",
      scope: "r_organization_social w_organization_social rw_organization_admin",
    });
    expect(u.toString()).not.toContain(SECRET);
  });

  it("takes the scope list, API version, redirect and webhook URL from the environment", () => {
    process.env.LINKEDIN_SCOPES = "r_organization_social_feed,w_organization_social_feed rw_organization_admin";
    process.env.LINKEDIN_API_VERSION = "202612";
    process.env.LINKEDIN_WEBHOOK_URL = "https://hooks.example.com/li";
    expect(linkedinScopes()).toEqual(["r_organization_social_feed", "w_organization_social_feed", "rw_organization_admin"]);
    expect(linkedinVersion()).toBe("202612");
    expect(linkedinWebhookConfig()).toEqual({ appId: "212345678", webhookUrl: "https://hooks.example.com/li" });
    process.env.LINKEDIN_API_VERSION = "latest";
    expect(linkedinVersion()).toBe("202611");
    delete process.env.LINKEDIN_APP_ID;
    expect(linkedinWebhookConfig()).toBeNull();
    delete process.env.LINKEDIN_CLIENT_SECRET;
    expect(linkedinOAuthConfig()).toBeNull();
  });

  it("classifies LinkedIn errors the way the outbox needs", () => {
    expect(classifyLinkedInError(401)).toBe("auth");
    expect(classifyLinkedInError(429)).toBe("rate_limit");
    expect(classifyLinkedInError(503)).toBe("transient");
    expect(classifyLinkedInError(403)).toBe("policy");
    expect(classifyLinkedInError(404)).toBe("policy");
    expect(classifyLinkedInError(400)).toBe("invalid");
  });

  it("finds the organizations the member administers (both spellings of the org field), with their names", async () => {
    const li = fakeLinkedIn();
    const api = new LinkedInApi(async () => ACCESS, li.fetchImpl);
    expect(await api.adminOrganizations()).toEqual([
      { orgUrn: ORG, personUrn: ADMIN },
      { orgUrn: OTHER_ORG, personUrn: ADMIN },
    ]);
    expect(li.calls[0]!.query).toBe("q=roleAssignee&role=ADMINISTRATOR&state=APPROVED&count=100&start=0");
    expect(await api.organizationName(ORG)).toBe("Bugmole");
    expect(await api.organizationName("urn:li:organization:404")).toBe("urn:li:organization:404");
  });
});

describe("LinkedInAdapter: actions", () => {
  it("replies with a nested comment as the organization, with the version and Rest.li headers and the token in the header only", async () => {
    const li = fakeLinkedIn();
    const result = await adapter(li.fetchImpl).perform(ctx(), row("reply", { targetId: C1, text: "Yes, it does." }), thread);
    const [call] = li.api("POST", "socialActions");
    // The parent comment's URN is the target, encoded as the docs show (parentheses kept, comma encoded).
    expect(call!.url).toBe("https://api.linkedin.com/rest/socialActions/urn%3Ali%3Acomment%3A(urn%3Ali%3Aactivity%3A7300000000000000101%2C7300000000000000201)/comments");
    expect(JSON.parse(call!.body!)).toEqual({ actor: ORG, object: POST_1, message: { text: "Yes, it does." }, parentComment: C1 });
    expect(call!.headers).toMatchObject({
      authorization: `Bearer ${ACCESS}`,
      "linkedin-version": "202611",
      "x-restli-protocol-version": "2.0.0",
      "content-type": "application/json",
    });
    expect(result.platformId).toMatch(/^urn:li:comment:\(urn:li:activity:7300000000000000101,79\d+\)$/);
    secretsStayOut(li.calls);
  });

  it("sends the overridden API version", async () => {
    process.env.LINKEDIN_API_VERSION = "202612";
    const li = fakeLinkedIn();
    await adapter(li.fetchImpl).perform(ctx(), row("reply", { targetId: C1, text: "hi" }), thread);
    expect(li.calls[0]!.headers["linkedin-version"]).toBe("202612");
  });

  it("builds the comment URN from x-restli-id when the body has none", async () => {
    const li = fakeLinkedIn({ "POST socialActions": { __status: 201, headers: { "x-restli-id": "123456" }, body: {} } });
    const result = await adapter(li.fetchImpl).perform(ctx(), row("reply", { targetId: C1, text: "hi" }), thread);
    expect(result.platformId).toBe(`urn:li:comment:(${ACTIVITY_1},123456)`);
  });

  it("comments on one of the organization's posts", async () => {
    const li = fakeLinkedIn();
    const result = await adapter(li.fetchImpl).perform(ctx(), row("comment", { targetId: POST_2, text: "Thanks all!" }), null as never);
    const [call] = li.api("POST", "socialActions");
    expect(call!.url).toBe(`https://api.linkedin.com/rest/socialActions/${encodeURIComponent(POST_2)}/comments`);
    expect(JSON.parse(call!.body!)).toEqual({ actor: ORG, object: POST_2, message: { text: "Thanks all!" } });
    expect(result.platformId).toMatch(/^urn:li:comment:/);
  });

  it("deletes the organization's comment as the organization, on its post", async () => {
    const li = fakeLinkedIn();
    await adapter(li.fetchImpl).perform(ctx(), row("delete", { targetId: R1B }), thread);
    const [call] = li.api("DELETE", "socialActions");
    expect(call!.url).toBe(`https://api.linkedin.com/rest/socialActions/${encodeURIComponent(POST_1)}/comments/7300000000000000212?actor=${encodeURIComponent(ORG)}`);
  });

  it("can't hide, like or DM, and refuses empty or over-long text before calling", async () => {
    const li = fakeLinkedIn();
    const a = adapter(li.fetchImpl);
    expect(a.actions).toEqual(["reply", "comment", "delete"]);
    for (const kind of ["hide", "like", "dm"]) await expect(a.perform(ctx(), row(kind, { targetId: C1 }), thread)).rejects.toMatchObject({ kind: "invalid" });
    await expect(a.perform(ctx(), row("reply", { targetId: C1, text: "x".repeat(1251) }), thread)).rejects.toBeInstanceOf(SocialRuleError);
    await expect(a.perform(ctx(), row("comment", { targetId: "urn:li:person:x", text: "hi" }), thread)).rejects.toBeInstanceOf(SocialRuleError);
    expect(() => checkLiText("  ")).toThrow(SocialRuleError);
    expect(li.calls).toHaveLength(0);
  });

  it("a throttled comment is retried after LinkedIn's minute; a 403 is blocked", async () => {
    const throttled = fakeLinkedIn({ "POST socialActions": { __status: 429, body: THROTTLED } });
    const err = await adapter(throttled.fetchImpl).perform(ctx(), row("reply", { targetId: C1, text: "hi" }), thread).catch((e) => e);
    const outcome = outcomeOf(err);
    expect(outcome).toMatchObject({ kind: "rate_limit", code: "101" });
    expect(outcome.retryAt).toBeGreaterThan(Date.now() + 50_000);
    expect(nextOutboxStep(outcome, 1, Date.now()).state).toBe("pending");
    const denied = fakeLinkedIn({ "POST socialActions": { __status: 403, body: NOT_ADMIN } });
    const e2 = await adapter(denied.fetchImpl).perform(ctx(), row("reply", { targetId: C1, text: "hi" }), thread).catch((e) => e);
    expect(nextOutboxStep(outcomeOf(e2), 1).state).toBe("blocked");
  });
});

describe("LinkedInAdapter: tokens", () => {
  it("refreshes an expired access token first, saves it, and keeps the refresh token's original year", async () => {
    const li = fakeLinkedIn();
    const c = ctx({ expiresAt: NOW - 1000 });
    await adapter(li.fetchImpl).perform(c, row("reply", { targetId: C1, text: "hi" }), thread);
    const [token] = li.api("POST", "accessToken");
    expect(token!.url).toBe("https://www.linkedin.com/oauth/v2/accessToken");
    expect(Object.fromEntries(new URLSearchParams(token!.body))).toEqual({ grant_type: "refresh_token", refresh_token: REFRESH, client_id: "86abcdefgh1234", client_secret: SECRET });
    expect(c.box.saved[0]).toMatchObject({ accessToken: FRESH, refreshToken: REFRESH, refreshTokenExpiresAt: NOW + 300 * DAY, expiresAt: NOW + 5_184_000_000 });
    expect(li.api("POST", "socialActions")[0]!.headers.authorization).toBe(`Bearer ${FRESH}`);
    secretsStayOut(li.calls);
  });

  it("refreshes once and retries when LinkedIn answers 401", async () => {
    let first = true;
    const li = fakeLinkedIn({ "POST socialActions": () => (first ? ((first = false), { __status: 401, body: UNAUTHORIZED }) : undefined) });
    const result = await adapter(li.fetchImpl).perform(ctx(), row("reply", { targetId: C1, text: "hi" }), thread);
    expect(result.platformId).toBeDefined();
    expect(li.api("POST", "accessToken")).toHaveLength(1);
    expect(li.api("POST", "socialActions").map((c) => c.headers.authorization)).toEqual([`Bearer ${ACCESS}`, `Bearer ${FRESH}`]);
  });

  it("without a refresh token, an expired or refused token is an auth failure (the account needs a reconnect)", async () => {
    const li = fakeLinkedIn({ "POST socialActions": { __status: 401, body: UNAUTHORIZED } });
    const e1 = await adapter(li.fetchImpl).perform(ctx({ refreshToken: undefined, refreshTokenExpiresAt: undefined }), row("reply", { targetId: C1, text: "hi" }), thread).catch((e) => e);
    expect(outcomeOf(e1).kind).toBe("auth");
    const e2 = await adapter(li.fetchImpl).perform(ctx({ refreshToken: undefined, expiresAt: NOW - 1 }), row("reply", { targetId: C1, text: "hi" }), thread).catch((e) => e);
    expect(outcomeOf(e2).kind).toBe("auth");
    expect(nextOutboxStep(outcomeOf(e2), 1).state).toBe("blocked");
  });

  it("a refused refresh (invalid_grant) is an auth failure", async () => {
    const li = fakeLinkedIn({ "POST accessToken": { __status: 400, body: INVALID_GRANT } });
    const e = await adapter(li.fetchImpl).perform(ctx({ expiresAt: NOW - 1 }), row("reply", { targetId: C1, text: "hi" }), thread).catch((err) => err);
    expect(outcomeOf(e)).toMatchObject({ kind: "auth", code: "invalid_grant" });
    expect(String(e.message)).not.toContain(REFRESH);
  });

  it("maintain refreshes a week before the 60 days end, and asks for a reconnect once the year is up", async () => {
    const li = fakeLinkedIn();
    const soon = ctx({ expiresAt: NOW + 3 * DAY }, { webhookExpiresAt: new Date(NOW + 200 * DAY).toISOString(), state: { subscriptionCheckedAt: new Date(NOW).toISOString(), subscriptionStatus: "active" } });
    await adapter(li.fetchImpl).maintain(soon);
    expect(li.api("POST", "accessToken")).toHaveLength(1);
    expect(soon.box.state.grantExpiresAt).toBe(new Date(NOW + 300 * DAY).toISOString());
    await expect(adapter(li.fetchImpl).maintain(ctx({ refreshTokenExpiresAt: NOW - 1 }))).rejects.toMatchObject({ kind: "auth" });
    await expect(adapter(li.fetchImpl).maintain(ctx({ refreshToken: undefined, refreshTokenExpiresAt: undefined, expiresAt: NOW - 1 }))).rejects.toMatchObject({ kind: "auth" });
  });
});

describe("LinkedInAdapter: webhook subscription upkeep (maintain)", () => {
  const KEY = `(developerApplication:urn:li:developerApplication:212345678,user:${ADMIN},entity:${ORG},eventType:ORGANIZATION_SOCIAL_ACTION_NOTIFICATIONS)`;
  const iso = (t: number) => new Date(t).toISOString();

  it("subscribes a new account: looks, finds none, PUTs the webhook URL, reads the expiry back and records it", async () => {
    const li = fakeLinkedIn();
    const c = ctx();
    await adapter(li.fetchImpl).maintain(c);
    expect(li.calls.filter((x) => x.path.startsWith("eventSubscriptions")).map((x) => x.method)).toEqual(["GET", "PUT", "GET"]);
    const put = li.api("PUT", "eventSubscriptions")[0]!;
    expect(put.path).toBe(`eventSubscriptions/${KEY}`);
    // Values encoded, the compound key's own syntax not.
    expect(put.url).toContain(`eventSubscriptions/(developerApplication:urn%3Ali%3AdeveloperApplication%3A212345678,user:${encodeURIComponent(ADMIN)},`);
    expect(JSON.parse(put.body!)).toEqual({ webhook: "https://missive.example.com/hooks/social/linkedin" });
    expect(c.box.expiry).toEqual([[new Date(NOW), new Date(NOW + 300 * DAY)]]);
    expect(c.box.state).toMatchObject({ subscriptionStatus: "active", subscriptionCheckedAt: iso(NOW), subscriptionError: null });
  });

  it("leaves a healthy subscription alone between checks, and checks (without re-subscribing) every 12 hours", async () => {
    const li = fakeLinkedIn();
    const account = { webhookExpiresAt: iso(NOW + 200 * DAY), subscribedAt: iso(NOW - 10 * DAY), state: { subscriptionStatus: "active", subscriptionCheckedAt: iso(NOW - 60 * 60_000) } };
    await adapter(li.fetchImpl).maintain(ctx({}, account));
    expect(li.calls).toHaveLength(0);

    li.subscriptions.set(KEY, { expiresAt: String(NOW + 200 * DAY), webhook: "https://missive.example.com/hooks/social/linkedin" });
    const later = ctx({}, { ...account, state: { ...account.state, subscriptionCheckedAt: iso(NOW - LI_CHECK_EVERY_MS - 1) } });
    await adapter(li.fetchImpl).maintain(later);
    expect(li.calls.map((x) => x.method)).toEqual(["GET"]);
    expect(later.box.expiry).toEqual([[new Date(NOW - 10 * DAY), new Date(NOW + 200 * DAY)]]);
  });

  it("re-subscribes when the check finds the subscription gone (LinkedIn dropped it)", async () => {
    const li = fakeLinkedIn();
    const c = ctx({}, { webhookExpiresAt: iso(NOW + 200 * DAY), state: { subscriptionStatus: "active", subscriptionCheckedAt: iso(NOW - LI_CHECK_EVERY_MS - 1) } });
    await adapter(li.fetchImpl).maintain(c);
    expect(li.calls.map((x) => x.method)).toEqual(["GET", "PUT", "GET"]);
    expect(c.box.state.subscriptionStatus).toBe("active");
  });

  it("renews in the week before it ends, straight away (no check first)", async () => {
    const li = fakeLinkedIn();
    const c = ctx({}, { webhookExpiresAt: iso(NOW + 3 * DAY), state: { subscriptionStatus: "active", subscriptionCheckedAt: iso(NOW - 60_000) } });
    await adapter(li.fetchImpl).maintain(c);
    expect(li.calls.map((x) => x.method)).toEqual(["PUT", "GET"]);
    expect(c.box.expiry.at(-1)![1]).toEqual(new Date(NOW + 300 * DAY));
  });

  it("near the grant's end renewal can't help: it's marked expiring and not retried every poll", async () => {
    const li = fakeLinkedIn({ "GET eventSubscriptions": { expiresAt: String(NOW + 2 * DAY) } });
    const c = ctx({ refreshTokenExpiresAt: NOW + 2 * DAY }, { webhookExpiresAt: iso(NOW + 2 * DAY), state: { subscriptionStatus: "active", subscriptionCheckedAt: iso(NOW - 60_000) } });
    await adapter(li.fetchImpl).maintain(c);
    expect(c.box.state.subscriptionStatus).toBe("expiring");
    const calls = li.calls.length;
    // The next poll, half an hour later: nothing (until the 12-hour check).
    await adapter(li.fetchImpl, NOW + 30 * 60_000).maintain(ctx({ refreshTokenExpiresAt: NOW + 2 * DAY }, { webhookExpiresAt: iso(NOW + 2 * DAY), state: c.box.state }));
    expect(li.calls.length).toBe(calls);
  });

  it("a refused subscription (no longer an admin) is recorded for Settings and doesn't stop polling", async () => {
    const li = fakeLinkedIn({ "GET eventSubscriptions": { __status: 404, body: { status: 404 } }, "PUT eventSubscriptions": { __status: 403, body: NOT_ADMIN } });
    const c = ctx();
    await adapter(li.fetchImpl).maintain(c);
    expect(c.box.state).toMatchObject({ subscriptionStatus: "error", subscriptionError: expect.stringMatching(/Not enough permissions/) });
    expect(c.box.expiry).toEqual([]);
  });

  it("a 401 while subscribing (and no way to refresh) is an auth failure", async () => {
    const li = fakeLinkedIn({ "GET eventSubscriptions": { __status: 401, body: UNAUTHORIZED } });
    await expect(adapter(li.fetchImpl).maintain(ctx({ refreshToken: undefined, refreshTokenExpiresAt: undefined }))).rejects.toMatchObject({ kind: "auth" });
  });

  it("without LINKEDIN_APP_ID it polls only, and says so", async () => {
    delete process.env.LINKEDIN_APP_ID;
    const li = fakeLinkedIn();
    const c = ctx();
    await adapter(li.fetchImpl).maintain(c);
    expect(li.calls).toHaveLength(0);
    expect(c.box.state.subscriptionStatus).toBe("not_configured");
  });
});

describe("LinkedInAdapter: polling", () => {
  it("reads recent posts' comments since the cursor, with replies, skipping old posts", async () => {
    const li = fakeLinkedIn();
    const items = await adapter(li.fetchImpl).poll(ctx(), new Date(NOW - 3 * 60 * 60_000));
    const posts = li.api("GET", "posts")[0]!;
    expect(posts.query).toBe(`q=author&author=${encodeURIComponent(ORG)}&count=10&start=0&sortBy=CREATED`);
    expect(posts.headers["x-restli-method"]).toBe("FINDER");
    // The 200-day-old post's comments aren't read in a regular poll.
    expect(li.calls.some((c) => c.path.includes("7100000000000000003"))).toBe(false);
    // C2 is older than the cursor; C1's replies came from its own list (count 2), C3's (no summary, recent) too.
    expect(items.map((i) => i.messageId).sort()).toEqual([C1, C3, R1A, R1B].sort());
    expect(items.find((i) => i.messageId === R1B)).toMatchObject({ threadKey: C1, fromAccount: true, postId: POST_1, postExcerpt: "Bugmole 2.0 is out" });
    expect(items.find((i) => i.messageId === C3)).toMatchObject({ postId: POST_2, postExcerpt: "We're hiring: backend engineers" });
    expect(items.map((i) => i.messageId)).not.toContain(C2);
    secretsStayOut(li.calls);
  });

  it("dedupes within a poll and re-reads a comment's replies only when its count changed", async () => {
    const li = fakeLinkedIn();
    const a = adapter(li.fetchImpl);
    const first = await a.poll(ctx(), new Date(NOW - 3 * 60 * 60_000));
    expect(new Set(first.map((i) => i.messageId)).size).toBe(first.length);
    const repliesOf = (urn: string) => li.calls.filter((c) => c.method === "GET" && c.path === `socialActions/${urn}/comments`).length;
    expect(repliesOf(C1)).toBe(1);
    await a.poll(ctx(), new Date(NOW - 30 * 60_000));
    // C1's count is unchanged: not read again. C3 has no summary and is recent: read again (capped).
    expect(repliesOf(C1)).toBe(1);
    expect(repliesOf(C3)).toBe(2);
  });

  it("backfills deeper: more posts, older ones, every comment since the cursor", async () => {
    const li = fakeLinkedIn();
    const items = await adapter(li.fetchImpl).poll(ctx(), new Date(NOW - 14 * DAY));
    expect(li.api("GET", "posts")[0]!.query).toContain("count=50");
    expect(items.map((i) => i.messageId)).toContain(C2);
  });

  it("an expired grant fails the poll as auth (the account asks for a reconnect)", async () => {
    const li = fakeLinkedIn({ "GET posts": { __status: 401, body: UNAUTHORIZED } });
    const e = await adapter(li.fetchImpl).poll(ctx({ refreshToken: undefined }), new Date(NOW - 60_000)).catch((err) => err);
    expect(outcomeOf(e).kind).toBe("auth");
  });
});

describe("LinkedIn and Argus", () => {
  it("records every LinkedIn call as linkedin: replies, polls, subscriptions, token refreshes and failures", async () => {
    const tracker = createLinkTracker({ fetch: vi.fn() } as never, { service: "missive" });
    setSocialTrackerForTests(tracker);
    const li = fakeLinkedIn({ "POST socialActions": (call: Call) => (JSON.parse(call.body!).message.text === "fail" ? { __status: 429, body: THROTTLED } : undefined) });
    const a = adapter(li.fetchImpl);
    await a.perform(ctx({ expiresAt: 0 }), row("reply", { targetId: C1, text: "ok" }), thread); // token + comment
    await a.perform(ctx(), row("reply", { targetId: C1, text: "fail" }), thread).catch(() => undefined); // throttled
    await a.maintain(ctx()); // GET (404), PUT, GET
    const windows = tracker.pending();
    expect(windows).toHaveLength(1);
    // The subscription lookup's 404 is LinkedIn answering (not a failure), like any other 4xx.
    expect(windows[0]).toMatchObject({ target: "linkedin", ok: 5, failed: 1, failures: { rate_limited: 1 } });
  });
});

// The rest of the fixtures are used by the Postgres test; keep the import list honest.
void [C2, FAN_2, COMMENT_C3, COMMENTS];
