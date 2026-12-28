import { createHmac } from "node:crypto";
import { RuleActionSchema, type RuleAction } from "@theaiinc/missive-core";

/**
 * The "webhook" rule action: POST the matching email, raw RFC822 source
 * included, to an allowlisted URL, signed with HMAC-SHA256.
 *
 * Allowlist (backend env RULE_WEBHOOK_TARGETS): a JSON object mapping an
 * https origin to the NAME of the env var holding that target's secret, e.g.
 *   {"https://llm.valefront.com":"RULE_WEBHOOK_SECRET_VALEFRONT"}
 * The secret itself never lives in the database.
 *
 * Wire contract (receivers are built to it; don't change it):
 *   POST <url>, Content-Type: application/json
 *   {"missiveId","accountEmail","receivedAt","raw"}  (raw = base64 of the exact bytes)
 *   X-Missive-Timestamp: <unix seconds>
 *   X-Missive-Signature: v1=<hex HMAC-SHA256(secret, "<timestamp>.<body>")>
 */

/** Raw messages bigger than this are not sent. */
export const MAX_WEBHOOK_RAW_BYTES = 5 * 1024 * 1024;
/** Each attempt gives up after this long. */
export const WEBHOOK_TIMEOUT_MS = 10_000;
/** Attempts in all, the first included. */
export const MAX_WEBHOOK_ATTEMPTS = 5;
/** Wait before the next attempt, after attempt n (1-based) failed: BACKOFF[n - 1]. */
export const WEBHOOK_BACKOFF_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000, 6 * 3_600_000];
/**
 * Mail whose Date is this much older than when Missive stored it (old mail
 * brought in by a search or a first sync) is not sent: a webhook is for mail
 * as it arrives.
 */
export const WEBHOOK_MAX_MAIL_AGE_MS = 3 * 24 * 3_600_000;

export type WebhookTarget = { origin: string; secretEnv: string };
type Env = Record<string, string | undefined>;

/** The allowlist, origin → secret env var name. Malformed config allows nothing. */
export function webhookTargets(env: Env = process.env): Map<string, string> {
  const targets = new Map<string, string>();
  const text = env.RULE_WEBHOOK_TARGETS?.trim();
  if (!text) return targets;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return targets;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return targets;
  for (const [key, secretEnv] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof secretEnv !== "string" || !secretEnv) continue;
    try {
      const url = new URL(key);
      if (url.protocol === "https:") targets.set(url.origin, secretEnv);
    } catch {
      // not a URL: ignored
    }
  }
  return targets;
}

/**
 * Where a webhook URL may be sent, with its secret; or why not (a message
 * fit to show the person writing the rule; it never contains the secret).
 */
export function resolveWebhook(
  rawUrl: unknown,
  env: Env = process.env,
): { ok: true; url: URL; secret: string } | { ok: false; error: string } {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return { ok: false, error: "A webhook action needs params.url." };
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: "The webhook URL isn't a valid URL." };
  }
  if (url.protocol !== "https:") return { ok: false, error: "Webhook URLs must use https." };
  if (url.username || url.password) return { ok: false, error: "Webhook URLs can't carry a user name or password." };
  const secretEnv = webhookTargets(env).get(url.origin);
  if (!secretEnv) return { ok: false, error: `${url.origin} isn't an allowed webhook target.` };
  const secret = env[secretEnv];
  if (!secret) return { ok: false, error: `The webhook target ${url.origin} isn't configured on this server (no secret).` };
  return { ok: true, url, secret };
}

/** Whether an action is one rules really have: the AI makes others up ("export_to_csv"). */
const isRuleAction = (action: { type?: unknown } | null | undefined) => RuleActionSchema.shape.type.safeParse(action?.type).success;

/** Why a rule's actions can't be saved (the first problem), or null when they can. */
export function validateRuleActions(actions: RuleAction[] | undefined, env: Env = process.env): string | null {
  for (const action of actions ?? []) {
    if (!isRuleAction(action)) return `Rules can't do "${String(action?.type).slice(0, 50)}".`;
    if (action?.type !== "webhook") continue;
    const target = resolveWebhook(action.params?.url, env);
    if (!target.ok) return target.error;
  }
  return null;
}

/**
 * The actions an AI-proposed rule may have: never a webhook or a forward (it
 * sends mail nowhere), and never one that rules don't have.
 */
export function proposableActions<T extends { type: string }>(actions: T[] | undefined): T[] {
  return (Array.isArray(actions) ? actions : []).filter((a) => a?.type !== "webhook" && a?.type !== "forward" && isRuleAction(a));
}

export type WebhookPayload = {
  missiveId: string;
  accountEmail: string;
  /** When Missive's server stored the message (server clock), ISO. */
  receivedAt: string;
  /** The raw RFC822 bytes, base64. */
  raw: string;
};

export function webhookBody(p: { missiveId: string; accountEmail: string; receivedAt: string; raw: Buffer }): string {
  const payload: WebhookPayload = {
    missiveId: p.missiveId,
    accountEmail: p.accountEmail,
    receivedAt: p.receivedAt,
    raw: p.raw.toString("base64"),
  };
  return JSON.stringify(payload);
}

/** X-Missive-Signature for a body sent at `timestamp` (unix seconds). */
export function webhookSignature(secret: string, timestamp: number | string, body: string): string {
  return `v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

/** The request headers for one attempt, signed with a fresh timestamp. */
export function webhookHeaders(secret: string, body: string, now = Date.now()): Record<string, string> {
  const timestamp = Math.floor(now / 1000);
  return {
    "content-type": "application/json",
    "x-missive-timestamp": String(timestamp),
    "x-missive-signature": webhookSignature(secret, timestamp, body),
  };
}

/** When to try again after attempt `attempts` (1-based) failed, or null to give up. */
export function nextWebhookAttempt(attempts: number, now = Date.now()): Date | null {
  if (attempts >= MAX_WEBHOOK_ATTEMPTS) return null;
  const delay = WEBHOOK_BACKOFF_MS[Math.max(0, attempts - 1)] ?? WEBHOOK_BACKOFF_MS[WEBHOOK_BACKOFF_MS.length - 1]!;
  return new Date(now + delay);
}
