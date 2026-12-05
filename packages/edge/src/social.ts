// Bundled from source (the Worker has no build step for core); same format as the backend.
import { DataCipher } from "../../core/src/crypto";

/**
 * Social webhooks: Meta (Facebook Page, Messenger, Instagram), LinkedIn
 * (a company Page's ORGANIZATION_SOCIAL_ACTION_NOTIFICATIONS) and TikTok
 * (a business account's comment.update).
 *
 *   POST /hooks/social/meta | /hooks/social/linkedin | /hooks/social/tiktok
 *     1. verify the signature: Meta's X-Hub-Signature-256 (HMAC-SHA256 of the
 *        raw body, META_APP_SECRET); LinkedIn's X-LI-Signature (HMAC-SHA256 of
 *        "hmacsha256=" + the raw body, LINKEDIN_CLIENT_SECRET); TikTok's
 *        TikTok-Signature (t=<unix>,s=<hex HMAC-SHA256 of t + "." + the raw
 *        body>, TIKTOK_APP_SECRET; a stale t is refused)
 *     2. keep the event, encrypted, in R2 social/pending/<id>.json; answer 200 at once
 *     3. hand it to the API (/internal/social-events, INBOUND_SECRET) after
 *        answering; on success move it to social/done/ (a 400 goes to social/rejected/)
 *     4. the every-minute cron retries whatever is still in social/pending/
 *
 * Meta turns off a subscription that keeps failing, and the API container may
 * be asleep or rolling out, so the answer never waits on the API.
 * Nothing here logs a token, a secret or an event's content.
 */

export interface SocialEnv {
  INBOUND: R2Bucket;
  MISSIVE_DATA_KEY: string;
  /** The Meta app's App Secret: signs every webhook call. */
  META_APP_SECRET?: string;
  /** The Verify Token typed into the Meta app's webhook settings (hub.verify_token). */
  META_VERIFY_TOKEN?: string;
  /** The LinkedIn app's Client Secret: answers LinkedIn's challenge and signs every notification. */
  LINKEDIN_CLIENT_SECRET?: string;
  /** The TikTok API for Business developer app's Secret: signs every comment.update webhook. */
  TIKTOK_APP_SECRET?: string;
}

export type SocialSource = "meta" | "linkedin" | "tiktok";

/** Hands one event to the API; resolves to its answer, rejects when it can't be reached. */
export type ForwardEvent = (body: Uint8Array<ArrayBuffer>, id: string, platform: SocialSource) => Promise<Response>;

export const PENDING = "social/pending/";
export const DONE = "social/done/";
export const REJECTED = "social/rejected/";
/** The fast path is still running for anything younger; the cron leaves it alone. */
export const RETRY_AFTER_MS = 30_000;
const RETRY_BATCH = 50;
const MAX_BODY = 1024 * 1024;
const SCOPE = "system:social";

const te = new TextEncoder();
const text = (body: string, status: number) => new Response(body, { status, headers: { "content-type": "text/plain" } });

/** Compares two strings without stopping at the first difference. */
function sameString(a: string, b: string): boolean {
  const x = te.encode(a);
  const y = te.encode(b);
  if (x.byteLength !== y.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < x.byteLength; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[0-9a-f]{64}$/i.test(hex)) return null;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/**
 * X-Hub-Signature-256 ("sha256=<hex>") against the raw body as received.
 * crypto.subtle.verify compares the MAC in constant time.
 */
export async function verifyMetaSignature(secret: string | undefined, raw: ArrayBuffer | Uint8Array, header: string | null): Promise<boolean> {
  if (!secret || !header?.startsWith("sha256=")) return false;
  const signature = fromHex(header.slice(7));
  if (!signature) return false;
  const key = await crypto.subtle.importKey("raw", te.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, signature, new Uint8Array(raw));
}

/** GET: Meta's subscription handshake. Echoes hub.challenge when the verify token matches. */
export function metaHandshake(url: URL, verifyToken: string | undefined): Response {
  const mode = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token") ?? "";
  const challenge = url.searchParams.get("hub.challenge") ?? "";
  if (!verifyToken || mode !== "subscribe" || !sameString(token, verifyToken)) return text("Forbidden", 403);
  if (!/^[\w.-]{1,256}$/.test(challenge)) return text("Bad challenge", 400);
  return text(challenge, 200);
}

/** Lowercase hex of HMAC-SHA256(key, message). */
async function hmacHex(key: string, message: Uint8Array<ArrayBuffer>): Promise<string> {
  const k = await crypto.subtle.importKey("raw", te.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, message));
  return Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The prefix LinkedIn signs in front of the body (it is not in the header). */
const LI_SIGNED_PREFIX = te.encode("hmacsha256=");

/**
 * X-LI-Signature: lowercase hex HMAC-SHA256 (key: the app's Client Secret) of
 * "hmacsha256=" followed by the raw body
 * (learn.microsoft.com/linkedin/shared/api-guide/webhook-validation). The
 * header carries only the hex. Because the docs' wording has been read both
 * ways, a header that itself starts with "hmacsha256=" is accepted too, and so
 * is a MAC over the bare body (UNVERIFIED live which LinkedIn sends; every
 * variant still needs the secret). crypto.subtle.verify compares in constant time.
 */
export async function verifyLinkedInSignature(secret: string | undefined, raw: ArrayBuffer | Uint8Array, header: string | null): Promise<boolean> {
  if (!secret || !header) return false;
  const signature = fromHex(header.trim().replace(/^hmacsha256=/i, ""));
  if (!signature) return false;
  const key = await crypto.subtle.importKey("raw", te.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const body = new Uint8Array(raw);
  const prefixed = new Uint8Array(LI_SIGNED_PREFIX.byteLength + body.byteLength);
  prefixed.set(LI_SIGNED_PREFIX, 0);
  prefixed.set(body, LI_SIGNED_PREFIX.byteLength);
  if (await crypto.subtle.verify("HMAC", key, signature, prefixed)) return true;
  return crypto.subtle.verify("HMAC", key, signature, body);
}

/**
 * GET: LinkedIn's endpoint validation (on registration, then every 2 hours;
 * it must answer within 3 seconds or, after 3 failures, the webhook is
 * blocked). Answers {challengeCode, challengeResponse} where
 * challengeResponse = lowercase hex HMAC-SHA256(Client Secret, challengeCode).
 */
export async function linkedinChallenge(url: URL, secret: string | undefined): Promise<Response> {
  if (!secret) return text("Not configured", 503);
  const challengeCode = url.searchParams.get("challengeCode") ?? "";
  if (!/^[\w-]{1,128}$/.test(challengeCode)) return text("Bad challenge", 400);
  const challengeResponse = await hmacHex(secret, te.encode(challengeCode));
  return new Response(JSON.stringify({ challengeCode, challengeResponse }), { status: 200, headers: { "content-type": "application/json" } });
}

/** How far a TikTok-Signature's timestamp may be from now (a replayed old delivery is refused). */
export const TIKTOK_SIGNATURE_TOLERANCE_S = 5 * 60;

/**
 * TikTok-Signature: "t=<unix seconds>,s=<hex>", where s is the hex
 * HMAC-SHA256 (key: the developer app's Secret) of t + "." + the raw body
 * (business-api.tiktok.com/portal/docs/webhook-verification/v1.3). A t more
 * than 5 minutes from now is refused (replay). crypto.subtle.verify compares in
 * constant time. The parts may come in either order; unknown parts are ignored.
 */
export async function verifyTikTokSignature(
  secret: string | undefined,
  raw: ArrayBuffer | Uint8Array,
  header: string | null,
  nowMs = Date.now(),
): Promise<boolean> {
  if (!secret || !header) return false;
  const parts = new Map<string, string>();
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq > 0) parts.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  const t = parts.get("t") ?? "";
  const signature = fromHex(parts.get("s") ?? "");
  if (!/^\d{9,11}$/.test(t) || !signature) return false;
  if (Math.abs(nowMs / 1000 - Number(t)) > TIKTOK_SIGNATURE_TOLERANCE_S) return false;
  const key = await crypto.subtle.importKey("raw", te.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const prefix = te.encode(`${t}.`);
  const body = new Uint8Array(raw);
  const signed = new Uint8Array(prefix.byteLength + body.byteLength);
  signed.set(prefix, 0);
  signed.set(body, prefix.byteLength);
  return crypto.subtle.verify("HMAC", key, signature, signed);
}

const aad = (id: string) => `social/${id}`;
const pendingKey = (id: string) => `${PENDING}${id}.json`;

/**
 * POST: verifies, keeps and acknowledges one Meta event. The hand-over to the
 * API runs after the answer, through `waitUntil`.
 */
export async function metaWebhook(
  request: Request,
  env: SocialEnv,
  forward: ForwardEvent,
  waitUntil: (p: Promise<unknown>) => void,
): Promise<Response> {
  if (!env.META_APP_SECRET) return text("Not configured", 503);
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > MAX_BODY) return text("Too large", 413);
  const raw = new Uint8Array(await request.arrayBuffer());
  if (raw.byteLength > MAX_BODY) return text("Too large", 413);
  if (!(await verifyMetaSignature(env.META_APP_SECRET, raw, request.headers.get("x-hub-signature-256")))) {
    console.warn("Meta webhook with a bad signature", { bytes: raw.byteLength });
    return text("Bad signature", 401);
  }
  return keep(env, raw, "meta", forward, waitUntil);
}

/**
 * POST: verifies, keeps and acknowledges one LinkedIn notification batch
 * (LinkedIn retries a failed delivery every 5 minutes for 8 hours; the API
 * dedupes on notificationId).
 */
export async function linkedinWebhook(
  request: Request,
  env: SocialEnv,
  forward: ForwardEvent,
  waitUntil: (p: Promise<unknown>) => void,
): Promise<Response> {
  if (!env.LINKEDIN_CLIENT_SECRET) return text("Not configured", 503);
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > MAX_BODY) return text("Too large", 413);
  const raw = new Uint8Array(await request.arrayBuffer());
  if (raw.byteLength > MAX_BODY) return text("Too large", 413);
  if (!(await verifyLinkedInSignature(env.LINKEDIN_CLIENT_SECRET, raw, request.headers.get("x-li-signature")))) {
    console.warn("LinkedIn webhook with a bad signature", { bytes: raw.byteLength });
    return text("Bad signature", 401);
  }
  return keep(env, raw, "linkedin", forward, waitUntil);
}

/**
 * POST: verifies, keeps and acknowledges one TikTok webhook event
 * (comment.update for the business accounts that authorized comment.list;
 * the API dedupes and routes it by user_openid). There is no GET handshake.
 */
export async function tiktokWebhook(
  request: Request,
  env: SocialEnv,
  forward: ForwardEvent,
  waitUntil: (p: Promise<unknown>) => void,
  now = Date.now(),
): Promise<Response> {
  if (!env.TIKTOK_APP_SECRET) return text("Not configured", 503);
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > MAX_BODY) return text("Too large", 413);
  const raw = new Uint8Array(await request.arrayBuffer());
  if (raw.byteLength > MAX_BODY) return text("Too large", 413);
  if (!(await verifyTikTokSignature(env.TIKTOK_APP_SECRET, raw, request.headers.get("tiktok-signature"), now))) {
    console.warn("TikTok webhook with a bad signature", { bytes: raw.byteLength });
    return text("Bad signature", 401);
  }
  return keep(env, raw, "tiktok", forward, waitUntil);
}

/** Keeps a verified event in R2 (encrypted), answers 200 and hands it over after the answer. */
async function keep(env: SocialEnv, raw: Uint8Array<ArrayBuffer>, platform: SocialSource, forward: ForwardEvent, waitUntil: (p: Promise<unknown>) => void): Promise<Response> {
  const id = crypto.randomUUID();
  // Encrypted at rest like inbound mail, bound to the event id (not the key,
  // so it still opens after moving to done/). Throws if the key is missing:
  // Meta then retries, rather than the event being written in the clear.
  const sealed = await DataCipher.fromSecret(env.MISSIVE_DATA_KEY).encryptBytes(SCOPE, aad(id), raw);
  await env.INBOUND.put(pendingKey(id), sealed, {
    httpMetadata: { contentType: "application/octet-stream" },
    customMetadata: { encryption: "mv1", scope: SCOPE, platform },
  });
  waitUntil(deliverSocialEvent(env, forward, id).catch((e) => console.error("Social event hand-over failed", { id, reason: reason(e) })));
  return text("OK", 200);
}

export type DeliveryOutcome = "done" | "rejected" | "pending" | "missing";

/** Hands one kept event to the API and files it by the answer. */
export async function deliverSocialEvent(env: SocialEnv, forward: ForwardEvent, id: string): Promise<DeliveryOutcome> {
  const object = await env.INBOUND.get(pendingKey(id));
  if (!object) return "missing";
  const sealed = new Uint8Array(await object.arrayBuffer());
  // Events kept before LinkedIn existed carry no platform: they're Meta's.
  const kept = object.customMetadata?.platform;
  const platform: SocialSource = kept === "linkedin" || kept === "tiktok" ? kept : "meta";
  const raw = new Uint8Array(await DataCipher.fromSecret(env.MISSIVE_DATA_KEY).decryptBytes(SCOPE, aad(id), sealed));
  let response: Response;
  try {
    response = await forward(raw, id, platform);
  } catch (e) {
    console.warn("API unreachable for a social event; kept for the cron", { id, reason: reason(e) });
    return "pending";
  }
  // Only the status matters; drop the body.
  await response.body?.cancel().catch(() => undefined);
  if (response.ok) {
    await move(env, id, sealed, object.customMetadata, DONE);
    return "done";
  }
  if (response.status === 400) {
    console.error("API rejected a social event", { id, status: response.status });
    await move(env, id, sealed, object.customMetadata, REJECTED);
    return "rejected";
  }
  console.warn("API failed a social event; kept for the cron", { id, status: response.status });
  return "pending";
}

async function move(env: SocialEnv, id: string, sealed: Uint8Array, meta: Record<string, string> | undefined, prefix: string) {
  await env.INBOUND.put(`${prefix}${id}.json`, sealed, {
    httpMetadata: { contentType: "application/octet-stream" },
    customMetadata: meta ?? { encryption: "mv1", scope: SCOPE },
  });
  await env.INBOUND.delete(pendingKey(id));
}

/** The cron: retries events still in social/pending/ (oldest first, a batch per minute). */
export async function retryPendingSocial(
  env: SocialEnv,
  forward: ForwardEvent,
  now = Date.now(),
): Promise<Record<DeliveryOutcome, number>> {
  const counts: Record<DeliveryOutcome, number> = { done: 0, rejected: 0, pending: 0, missing: 0 };
  const listed = await env.INBOUND.list({ prefix: PENDING, limit: 1000 });
  const due = listed.objects
    .filter((o) => now - o.uploaded.getTime() >= RETRY_AFTER_MS)
    .sort((a, b) => a.uploaded.getTime() - b.uploaded.getTime())
    .slice(0, RETRY_BATCH);
  for (const o of due) {
    const id = o.key.slice(PENDING.length).replace(/\.json$/, "");
    const outcome = await deliverSocialEvent(env, forward, id).catch((e) => {
      console.error("Social event retry failed", { id, reason: reason(e) });
      return "pending" as const;
    });
    counts[outcome]++;
    // The API is down: the rest would fail the same way; try again next minute.
    if (outcome === "pending") break;
  }
  if (due.length) console.log("Social events retried", counts);
  return counts;
}

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);
