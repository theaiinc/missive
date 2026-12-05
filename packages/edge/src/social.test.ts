import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DONE,
  PENDING,
  REJECTED,
  RETRY_AFTER_MS,
  metaHandshake,
  metaWebhook,
  retryPendingSocial,
  verifyMetaSignature,
  type ForwardEvent,
  type SocialEnv,
} from "./social";

const APP_SECRET = "meta-app-secret-for-tests";
const VERIFY_TOKEN = "verify-token-for-tests";
const DATA_KEY = "test-key-0123456789abcdef0123456789abcdef";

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
  env = { INBOUND: bucket as unknown as R2Bucket, MISSIVE_DATA_KEY: DATA_KEY, META_APP_SECRET: APP_SECRET, META_VERIFY_TOKEN: VERIFY_TOKEN };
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
