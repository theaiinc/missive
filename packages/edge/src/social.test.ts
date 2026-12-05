import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DONE,
  PENDING,
  linkedinChallenge,
  linkedinWebhook,
  verifyLinkedInSignature,
  REJECTED,
  RETRY_AFTER_MS,
  metaHandshake,
  metaWebhook,
  retryPendingSocial,
  tiktokWebhook,
  TIKTOK_SIGNATURE_TOLERANCE_S,
  verifyMetaSignature,
  verifyTikTokSignature,
  type ForwardEvent,
  type SocialEnv,
} from "./social";

const APP_SECRET = "meta-app-secret-for-tests";
const VERIFY_TOKEN = "verify-token-for-tests";
const DATA_KEY = "test-key-0123456789abcdef0123456789abcdef";
const LI_SECRET = "linkedin-client-secret-for-tests";
const TT_SECRET = "tiktok-app-secret-for-tests";

const BODY = JSON.stringify({
  object: "page",
  entry: [{ id: "1234567890", time: 1_800_000_000, changes: [{ field: "feed", value: { item: "comment", message: "Hello" } }] }],
});
const sign = (body: string, secret = APP_SECRET) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

/** Enough of R2 for social.ts: put/get/delete/list, with upload times we can move. */
class FakeBucket {
  objects = new Map<string, { bytes: Uint8Array; uploaded: Date; customMetadata?: Record<string, string> }>();
  now = Date.now();
  async put(key: string, value: Uint8Array, options?: { customMetadata?: Record<string, string> }) {
    this.objects.set(key, { bytes: new Uint8Array(value), uploaded: new Date(this.now), customMetadata: options?.customMetadata });
    return {};
  }
  async get(key: string) {
    const o = this.objects.get(key);
    if (!o) return null;
    return { customMetadata: o.customMetadata, arrayBuffer: async () => o.bytes.slice().buffer };
  }
  async delete(key: string) {
    this.objects.delete(key);
  }
  async list({ prefix }: { prefix: string }) {
    return {
      objects: [...this.objects.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, o]) => ({ key, uploaded: o.uploaded })),
    };
  }
  keys(prefix: string) {
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix));
  }
}

let bucket: FakeBucket;
let env: SocialEnv;
let pending: Promise<unknown>[];
const waitUntil = (p: Promise<unknown>) => void pending.push(p);
const settle = () => Promise.all(pending);

const post = (body: string, signature: string | null) =>
  new Request("https://missive.theaiinc.com/hooks/social/meta", {
    method: "POST",
    headers: signature ? { "x-hub-signature-256": signature, "content-type": "application/json" } : { "content-type": "application/json" },
    body,
  });

/** An API that records what it was handed and answers `status` (or throws: unreachable). */
function apiAnswering(status: number | "down") {
  const received: { body: string; id: string; platform: string }[] = [];
  const forward: ForwardEvent = async (body, id, platform) => {
    if (status === "down") throw new Error("Container is not running");
    received.push({ body: new TextDecoder().decode(body), id, platform });
    return new Response(JSON.stringify({ ok: true }), { status });
  };
  return { forward, received };
}

beforeEach(() => {
  bucket = new FakeBucket();
  env = { INBOUND: bucket as unknown as R2Bucket, MISSIVE_DATA_KEY: DATA_KEY, META_APP_SECRET: APP_SECRET, META_VERIFY_TOKEN: VERIFY_TOKEN, LINKEDIN_CLIENT_SECRET: LI_SECRET, TIKTOK_APP_SECRET: TT_SECRET };
  pending = [];
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
});

describe("verifyMetaSignature", () => {
  const raw = new TextEncoder().encode(BODY);

  it("accepts the HMAC-SHA256 of the raw body with the app secret", async () => {
    expect(await verifyMetaSignature(APP_SECRET, raw, sign(BODY))).toBe(true);
  });

  it("refuses a tampered body", async () => {
    const tampered = new TextEncoder().encode(BODY.replace("Hello", "Hullo"));
    expect(await verifyMetaSignature(APP_SECRET, tampered, sign(BODY))).toBe(false);
  });

  it("refuses a signature made with another secret", async () => {
    expect(await verifyMetaSignature(APP_SECRET, raw, sign(BODY, "someone-elses-secret"))).toBe(false);
  });

  it("refuses a missing, malformed or sha1 header, and a missing secret", async () => {
    expect(await verifyMetaSignature(APP_SECRET, raw, null)).toBe(false);
    expect(await verifyMetaSignature(APP_SECRET, raw, "sha256=nothex")).toBe(false);
    expect(await verifyMetaSignature(APP_SECRET, raw, sign(BODY).replace("sha256=", "sha1="))).toBe(false);
    expect(await verifyMetaSignature(undefined, raw, sign(BODY))).toBe(false);
  });

  it("checks the bytes as sent, not a re-serialization", async () => {
    const spaced = BODY.replace(":", ": ");
    expect(await verifyMetaSignature(APP_SECRET, new TextEncoder().encode(spaced), sign(BODY))).toBe(false);
    expect(await verifyMetaSignature(APP_SECRET, new TextEncoder().encode(spaced), sign(spaced))).toBe(true);
  });
});

describe("metaHandshake", () => {
  const url = (params: Record<string, string>) => new URL(`https://missive.theaiinc.com/hooks/social/meta?${new URLSearchParams(params)}`);

  it("echoes hub.challenge when the verify token matches", async () => {
    const response = metaHandshake(url({ "hub.mode": "subscribe", "hub.verify_token": VERIFY_TOKEN, "hub.challenge": "1158201444" }), VERIFY_TOKEN);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("1158201444");
  });

  it("refuses a wrong token, another mode, or no token configured", () => {
    expect(metaHandshake(url({ "hub.mode": "subscribe", "hub.verify_token": "wrong", "hub.challenge": "1" }), VERIFY_TOKEN).status).toBe(403);
    expect(metaHandshake(url({ "hub.mode": "unsubscribe", "hub.verify_token": VERIFY_TOKEN, "hub.challenge": "1" }), VERIFY_TOKEN).status).toBe(403);
    expect(metaHandshake(url({ "hub.mode": "subscribe", "hub.verify_token": "", "hub.challenge": "1" }), undefined).status).toBe(403);
  });

  it("doesn't reflect markup as the challenge", () => {
    const response = metaHandshake(url({ "hub.mode": "subscribe", "hub.verify_token": VERIFY_TOKEN, "hub.challenge": "<script>" }), VERIFY_TOKEN);
    expect(response.status).toBe(400);
  });
});

describe("metaWebhook", () => {
  it("keeps the event encrypted in pending/, answers 200, then moves it to done/ once the API takes it", async () => {
    const api = apiAnswering(200);
    const response = await metaWebhook(post(BODY, sign(BODY)), env, api.forward, waitUntil);
    expect(response.status).toBe(200);
    // Kept before answering, and not in the clear.
    const [key] = bucket.keys(PENDING);
    expect(key).toMatch(/^social\/pending\/[0-9a-f-]{36}\.json$/);
    expect(new TextDecoder().decode(bucket.objects.get(key!)!.bytes)).not.toContain("Hello");

    await settle();
    expect(api.received).toEqual([{ body: BODY, id: key!.slice(PENDING.length, -5), platform: "meta" }]);
    expect(bucket.keys(PENDING)).toEqual([]);
    expect(bucket.keys(DONE)).toEqual([`${DONE}${key!.slice(PENDING.length)}`]);
  });

  it("refuses a bad signature without keeping anything", async () => {
    const api = apiAnswering(200);
    expect((await metaWebhook(post(BODY, sign(BODY, "wrong-secret")), env, api.forward, waitUntil)).status).toBe(401);
    expect((await metaWebhook(post(BODY, null), env, api.forward, waitUntil)).status).toBe(401);
    await settle();
    expect(bucket.objects.size).toBe(0);
    expect(api.received).toEqual([]);
  });

  it("answers 503 until META_APP_SECRET is set", async () => {
    const response = await metaWebhook(post(BODY, sign(BODY)), { ...env, META_APP_SECRET: undefined }, apiAnswering(200).forward, waitUntil);
    expect(response.status).toBe(503);
  });

  it("still answers 200 when the API is down, and leaves the event in pending/", async () => {
    const response = await metaWebhook(post(BODY, sign(BODY)), env, apiAnswering("down").forward, waitUntil);
    expect(response.status).toBe(200);
    await settle();
    expect(bucket.keys(PENDING)).toHaveLength(1);
    expect(bucket.keys(DONE)).toEqual([]);
  });

  it("files an event the API calls invalid under rejected/", async () => {
    await metaWebhook(post(BODY, sign(BODY)), env, apiAnswering(400).forward, waitUntil);
    await settle();
    expect(bucket.keys(PENDING)).toEqual([]);
    expect(bucket.keys(REJECTED)).toHaveLength(1);
  });

  it("never logs the body, signature or secrets", async () => {
    await metaWebhook(post(BODY, sign(BODY, "wrong")), env, apiAnswering("down").forward, waitUntil);
    await metaWebhook(post(BODY, sign(BODY)), env, apiAnswering("down").forward, waitUntil);
    await settle();
    const logged = JSON.stringify([...vi.mocked(console.warn).mock.calls, ...vi.mocked(console.error).mock.calls, ...vi.mocked(console.log).mock.calls]);
    expect(logged).not.toMatch(/Hello|sha256=|meta-app-secret|verify-token/);
  });
});

describe("retryPendingSocial (cron)", () => {
  it("leaves events in pending/ while the container is unreachable, then delivers them once it's back", async () => {
    await metaWebhook(post(BODY, sign(BODY)), env, apiAnswering("down").forward, waitUntil);
    await settle();
    const later = Date.now() + RETRY_AFTER_MS + 1_000;

    const down = await retryPendingSocial(env, apiAnswering("down").forward, later);
    expect(down.pending).toBe(1);
    expect(bucket.keys(PENDING)).toHaveLength(1);

    const api = apiAnswering(200);
    const up = await retryPendingSocial(env, api.forward, later + 60_000);
    expect(up).toMatchObject({ done: 1, pending: 0 });
    expect(api.received.map((r) => r.body)).toEqual([BODY]);
    expect(bucket.keys(PENDING)).toEqual([]);
    expect(bucket.keys(DONE)).toHaveLength(1);
  });

  it("leaves a just-received event to the request that is still handing it over", async () => {
    await metaWebhook(post(BODY, sign(BODY)), env, apiAnswering("down").forward, waitUntil);
    await settle();
    const api = apiAnswering(200);
    expect(await retryPendingSocial(env, api.forward, Date.now())).toMatchObject({ done: 0, pending: 0 });
    expect(api.received).toEqual([]);
  });

  it("keeps retrying while the API fails with a server error", async () => {
    await metaWebhook(post(BODY, sign(BODY)), env, apiAnswering("down").forward, waitUntil);
    await settle();
    const result = await retryPendingSocial(env, apiAnswering(503).forward, Date.now() + RETRY_AFTER_MS + 1);
    expect(result.pending).toBe(1);
    expect(bucket.keys(PENDING)).toHaveLength(1);
  });
});

// ── LinkedIn ──

const LI_BODY = JSON.stringify({
  type: "ORGANIZATION_SOCIAL_ACTION_NOTIFICATIONS",
  notifications: [
    {
      notificationId: 4406004,
      organizationalEntity: "urn:li:organization:12345",
      action: "COMMENT",
      sourcePost: "urn:li:activity:7300000000000000001",
      generatedActivity: "urn:li:comment:(urn:li:activity:7300000000000000001,7300000000000000777)",
      decoratedGeneratedActivity: { comment: { entity: "urn:li:comment:(urn:li:activity:7300000000000000001,7300000000000000777)", owner: "urn:li:person:abc", text: "Great post" } },
      lastModifiedAt: 1_800_000_000_000,
    },
  ],
});
/** LinkedIn's documented signature: hex HMAC-SHA256 of "hmacsha256=" + body, the hex alone in the header. */
const liSign = (body: string, secret = LI_SECRET) => createHmac("sha256", secret).update(`hmacsha256=${body}`).digest("hex");
const liPost = (body: string, signature: string | null) =>
  new Request("https://missive.theaiinc.com/hooks/social/linkedin", {
    method: "POST",
    headers: signature ? { "x-li-signature": signature, "content-type": "application/json" } : { "content-type": "application/json" },
    body,
  });

describe("linkedinChallenge", () => {
  const url = (code: string) => new URL(`https://missive.theaiinc.com/hooks/social/linkedin?challengeCode=${encodeURIComponent(code)}&applicationId=123`);

  it("answers the challenge with the hex HMAC-SHA256 of the code under the client secret, as JSON", async () => {
    const code = "890e4665-4dfe-4ab1-b689-ed553bceeed1";
    const response = await linkedinChallenge(url(code), LI_SECRET);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.json()).toEqual({ challengeCode: code, challengeResponse: createHmac("sha256", LI_SECRET).update(code).digest("hex") });
  });

  it("answers 503 without a secret, and 400 for a missing or odd code", async () => {
    expect((await linkedinChallenge(url("abc"), undefined)).status).toBe(503);
    expect((await linkedinChallenge(new URL("https://missive.theaiinc.com/hooks/social/linkedin"), LI_SECRET)).status).toBe(400);
    expect((await linkedinChallenge(url("<script>"), LI_SECRET)).status).toBe(400);
  });
});

describe("verifyLinkedInSignature", () => {
  const raw = new TextEncoder().encode(LI_BODY);

  it("accepts the documented signature (over hmacsha256= + body), with or without the prefix in the header", async () => {
    expect(await verifyLinkedInSignature(LI_SECRET, raw, liSign(LI_BODY))).toBe(true);
    expect(await verifyLinkedInSignature(LI_SECRET, raw, `hmacsha256=${liSign(LI_BODY)}`)).toBe(true);
    expect(await verifyLinkedInSignature(LI_SECRET, raw, liSign(LI_BODY).toUpperCase())).toBe(true);
  });

  it("also accepts a MAC over the bare body (the docs have been read both ways)", async () => {
    expect(await verifyLinkedInSignature(LI_SECRET, raw, createHmac("sha256", LI_SECRET).update(LI_BODY).digest("hex"))).toBe(true);
  });

  it("refuses a tampered body, another secret, a malformed or missing header, and a missing secret", async () => {
    expect(await verifyLinkedInSignature(LI_SECRET, new TextEncoder().encode(LI_BODY.replace("Great", "Grate")), liSign(LI_BODY))).toBe(false);
    expect(await verifyLinkedInSignature(LI_SECRET, raw, liSign(LI_BODY, "someone-elses-secret"))).toBe(false);
    expect(await verifyLinkedInSignature(LI_SECRET, raw, "nothex")).toBe(false);
    expect(await verifyLinkedInSignature(LI_SECRET, raw, `sha256=${liSign(LI_BODY)}`)).toBe(false);
    expect(await verifyLinkedInSignature(LI_SECRET, raw, null)).toBe(false);
    expect(await verifyLinkedInSignature(undefined, raw, liSign(LI_BODY))).toBe(false);
  });
});

describe("linkedinWebhook", () => {
  it("keeps a signed batch encrypted, answers 200, and hands it to the API as linkedin", async () => {
    const api = apiAnswering(200);
    const response = await linkedinWebhook(liPost(LI_BODY, liSign(LI_BODY)), env, api.forward, waitUntil);
    expect(response.status).toBe(200);
    const [key] = bucket.keys(PENDING);
    expect(new TextDecoder().decode(bucket.objects.get(key!)!.bytes)).not.toContain("Great post");
    expect(bucket.objects.get(key!)!.customMetadata?.platform).toBe("linkedin");
    await settle();
    expect(api.received).toEqual([{ body: LI_BODY, id: key!.slice(PENDING.length, -5), platform: "linkedin" }]);
    expect(bucket.keys(DONE)).toHaveLength(1);
  });

  it("refuses a bad or missing signature without keeping anything, and answers 503 without a secret", async () => {
    const api = apiAnswering(200);
    expect((await linkedinWebhook(liPost(LI_BODY, liSign(LI_BODY, "wrong")), env, api.forward, waitUntil)).status).toBe(401);
    expect((await linkedinWebhook(liPost(LI_BODY, null), env, api.forward, waitUntil)).status).toBe(401);
    expect((await linkedinWebhook(liPost(LI_BODY, liSign(LI_BODY)), { ...env, LINKEDIN_CLIENT_SECRET: undefined }, api.forward, waitUntil)).status).toBe(503);
    await settle();
    expect(bucket.objects.size).toBe(0);
    expect(api.received).toEqual([]);
  });

  it("the cron retries a kept LinkedIn event as linkedin, and never logs its content or the secret", async () => {
    await linkedinWebhook(liPost(LI_BODY, liSign(LI_BODY)), env, apiAnswering("down").forward, waitUntil);
    await linkedinWebhook(liPost(LI_BODY, liSign(LI_BODY, "wrong")), env, apiAnswering("down").forward, waitUntil);
    await settle();
    const api = apiAnswering(200);
    expect(await retryPendingSocial(env, api.forward, Date.now() + RETRY_AFTER_MS + 1_000)).toMatchObject({ done: 1 });
    expect(api.received.map((r) => r.platform)).toEqual(["linkedin"]);
    const logged = JSON.stringify([...vi.mocked(console.warn).mock.calls, ...vi.mocked(console.error).mock.calls, ...vi.mocked(console.log).mock.calls]);
    expect(logged).not.toMatch(/Great post|linkedin-client-secret|urn:li:person/);
  });
});

// TikTok's comment.update, as documented: `content` is a JSON string whose ids exceed 2^53.
const TT_BODY = JSON.stringify({
  client_key: "bwo1m23456a7k89",
  event: "comment.update",
  create_time: 1_800_000_000,
  user_openid: "_000abTikTokBusiness",
  content: JSON.stringify({ comment_action: "insert", text: "Love this video" }).replace("{", '{"comment_id":7247303576418566913,"video_id":7203946942097902849,'),
});
const T_NOW = 1_800_000_100_000;
const ttSign = (body: string, t = Math.floor(T_NOW / 1000), secret = TT_SECRET) => `t=${t},s=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
const ttPost = (body: string, signature: string | null) =>
  new Request("https://missive.theaiinc.com/hooks/social/tiktok", {
    method: "POST",
    headers: signature ? { "tiktok-signature": signature, "content-type": "application/json" } : { "content-type": "application/json" },
    body,
  });

describe("verifyTikTokSignature", () => {
  const raw = new TextEncoder().encode(TT_BODY);

  it("accepts the hex HMAC-SHA256 of t + '.' + the raw body under the app secret, in either part order", async () => {
    expect(await verifyTikTokSignature(TT_SECRET, raw, ttSign(TT_BODY), T_NOW)).toBe(true);
    const [t, s] = ttSign(TT_BODY).split(",");
    expect(await verifyTikTokSignature(TT_SECRET, raw, `${s}, ${t}`, T_NOW)).toBe(true);
    expect(await verifyTikTokSignature(TT_SECRET, raw, ttSign(TT_BODY).toUpperCase().replace("T=", "t=").replace("S=", "s="), T_NOW)).toBe(true);
  });

  it("refuses a tampered body, another secret, a timestamp swapped after signing, and a bare-body MAC", async () => {
    expect(await verifyTikTokSignature(TT_SECRET, new TextEncoder().encode(TT_BODY.replace("Love", "Hate")), ttSign(TT_BODY), T_NOW)).toBe(false);
    expect(await verifyTikTokSignature(TT_SECRET, raw, ttSign(TT_BODY, undefined, "someone-elses-secret"), T_NOW)).toBe(false);
    const t = Math.floor(T_NOW / 1000);
    const s = ttSign(TT_BODY, t).split(",")[1];
    expect(await verifyTikTokSignature(TT_SECRET, raw, `t=${t + 1},${s}`, T_NOW)).toBe(false);
    expect(await verifyTikTokSignature(TT_SECRET, raw, `t=${t},s=${createHmac("sha256", TT_SECRET).update(TT_BODY).digest("hex")}`, T_NOW)).toBe(false);
  });

  it("refuses a stale or future timestamp (replay), and a malformed or missing header or secret", async () => {
    const t = Math.floor(T_NOW / 1000);
    expect(await verifyTikTokSignature(TT_SECRET, raw, ttSign(TT_BODY, t - TIKTOK_SIGNATURE_TOLERANCE_S + 5), T_NOW)).toBe(true);
    expect(await verifyTikTokSignature(TT_SECRET, raw, ttSign(TT_BODY, t - TIKTOK_SIGNATURE_TOLERANCE_S - 5), T_NOW)).toBe(false);
    expect(await verifyTikTokSignature(TT_SECRET, raw, ttSign(TT_BODY, t + TIKTOK_SIGNATURE_TOLERANCE_S + 5), T_NOW)).toBe(false);
    expect(await verifyTikTokSignature(TT_SECRET, raw, ttSign(TT_BODY).split(",")[1]!, T_NOW)).toBe(false);
    expect(await verifyTikTokSignature(TT_SECRET, raw, `t=${t},s=nothex`, T_NOW)).toBe(false);
    expect(await verifyTikTokSignature(TT_SECRET, raw, `sha256=${ttSign(TT_BODY).split("s=")[1]}`, T_NOW)).toBe(false);
    expect(await verifyTikTokSignature(TT_SECRET, raw, null, T_NOW)).toBe(false);
    expect(await verifyTikTokSignature(undefined, raw, ttSign(TT_BODY), T_NOW)).toBe(false);
  });
});

describe("tiktokWebhook", () => {
  it("keeps a signed event encrypted (the raw bytes, so the big ids survive), answers 200, and hands it to the API as tiktok", async () => {
    const api = apiAnswering(200);
    const response = await tiktokWebhook(ttPost(TT_BODY, ttSign(TT_BODY)), env, api.forward, waitUntil, T_NOW);
    expect(response.status).toBe(200);
    const [key] = bucket.keys(PENDING);
    expect(new TextDecoder().decode(bucket.objects.get(key!)!.bytes)).not.toContain("Love this video");
    expect(bucket.objects.get(key!)!.customMetadata?.platform).toBe("tiktok");
    await settle();
    expect(api.received).toEqual([{ body: TT_BODY, id: key!.slice(PENDING.length, -5), platform: "tiktok" }]);
    expect(api.received[0]!.body).toContain("7247303576418566913");
    expect(bucket.keys(DONE)).toHaveLength(1);
  });

  it("refuses a bad, stale or missing signature without keeping anything, and answers 503 without a secret", async () => {
    const api = apiAnswering(200);
    expect((await tiktokWebhook(ttPost(TT_BODY, ttSign(TT_BODY, undefined, "wrong")), env, api.forward, waitUntil, T_NOW)).status).toBe(401);
    expect((await tiktokWebhook(ttPost(TT_BODY, ttSign(TT_BODY, Math.floor(T_NOW / 1000) - 3600)), env, api.forward, waitUntil, T_NOW)).status).toBe(401);
    expect((await tiktokWebhook(ttPost(TT_BODY, null), env, api.forward, waitUntil, T_NOW)).status).toBe(401);
    expect((await tiktokWebhook(ttPost(TT_BODY, ttSign(TT_BODY)), { ...env, TIKTOK_APP_SECRET: undefined }, api.forward, waitUntil, T_NOW)).status).toBe(503);
    await settle();
    expect(bucket.objects.size).toBe(0);
    expect(api.received).toEqual([]);
  });

  it("the cron retries a kept TikTok event as tiktok, and never logs its content or the secret", async () => {
    await tiktokWebhook(ttPost(TT_BODY, ttSign(TT_BODY)), env, apiAnswering("down").forward, waitUntil, T_NOW);
    await tiktokWebhook(ttPost(TT_BODY, ttSign(TT_BODY, undefined, "wrong")), env, apiAnswering("down").forward, waitUntil, T_NOW);
    await settle();
    const api = apiAnswering(200);
    expect(await retryPendingSocial(env, api.forward, Date.now() + RETRY_AFTER_MS + 1_000)).toMatchObject({ done: 1 });
    expect(api.received.map((r) => r.platform)).toEqual(["tiktok"]);
    const logged = JSON.stringify([...vi.mocked(console.warn).mock.calls, ...vi.mocked(console.error).mock.calls, ...vi.mocked(console.log).mock.calls]);
    expect(logged).not.toMatch(/Love this video|tiktok-app-secret|_000abTikTok/);
  });
});
