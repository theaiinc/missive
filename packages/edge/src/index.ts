import { Container } from "@cloudflare/containers";
// Bundled from source (the Worker has no build step for core); same format as the backend.
import { DataCipher } from "../../core/src/crypto";
import { AI_MODEL, WRITING_MODEL, aiUsage, chatCompletions, type AiEnv } from "./ai";
import { imageProxy } from "./image-proxy";
import { STUCK_AFTER_MS, rolloutStep, type RolloutState } from "./rollout";
import { linkedinChallenge, linkedinWebhook, metaHandshake, metaWebhook, retryPendingSocial, tiktokWebhook, type ForwardEvent } from "./social";

export { AiBudget } from "./ai";

// One API instance: it runs the sync scheduler, which must not run twice.
const INSTANCE = "api";
const API_PORT = 4000;

export interface Env extends AiEnv {
  /**
   * The build this Worker was deployed with, the same id baked into the API
   * image (scripts/stamp-build.mjs). Unset (a deploy without the script) turns
   * off the restart-until-current check in the cron.
   */
  MISSIVE_BUILD?: string;
  API: DurableObjectNamespace<MissiveApi>;
  ASSETS: Fetcher;
  EMAIL: SendEmail;
  INBOUND: R2Bucket;
  APP_URL: string;
  AEGIS_ISSUER: string;
  AEGIS_CLIENT_ID: string;
  /** More addresses Missive is served at, "host=clientId,…" (backend auth/sites.ts). */
  MISSIVE_SITES?: string;
  MISSIVE_ORG_NAMES?: string;
  /**
   * "domain=address,…": mail for a domain's addresses that aren't Missive
   * mailboxes is forwarded to that (Email Routing–verified) address instead
   * of being rejected, so Missive can take a domain's catch-all.
   */
  FORWARD_UNKNOWN?: string;
  /**
   * "domain=url,…": domains whose zone is in another Cloudflare account, so
   * Email Routing and Email Sending for them run in a relay Worker there
   * (relay/). Sends from these domains go to the relay's /send.
   */
  SEND_RELAYS?: string;
  MISSIVE_ORGANIZER?: string;
  /** The organizer only files mail received from this time on (ISO date). */
  ORGANIZER_SINCE?: string;
  // Secrets
  DATABASE_URL: string;
  SESSION_SECRET: string;
  AEGIS_CLIENT_SECRET: string;
  /** The Worker proves itself to the API with this when it hands over mail. */
  INBOUND_SECRET: string;
  /** Master key for email data at rest (see core/src/crypto.ts). */
  MISSIVE_DATA_KEY: string;
  /** Bearer token for the admin API (mailbox invitations). */
  ADMIN_TOKEN?: string;
  /** The API proves itself to the Worker with this when it sends mail. */
  EDGE_SECRET: string;
  /** Optional: this Worker and its relays (SEND_RELAYS) prove themselves to each other with this. */
  RELAY_SECRET?: string;
  /** Optional: OAuth apps for connecting Gmail / Outlook accounts (Settings). Redirect: APP_URL/oauth. */
  GMAIL_CLIENT_ID?: string;
  GMAIL_CLIENT_SECRET?: string;
  OUTLOOK_CLIENT_ID?: string;
  OUTLOOK_CLIENT_SECRET?: string;
  OUTLOOK_TENANT?: string;
  /** Optional: the Google Calendar OAuth app (read-only calendars), separate from Gmail's. Redirect: APP_URL/oauth. */
  GCAL_CLIENT_ID?: string;
  GCAL_CLIENT_SECRET?: string;
  /** Optional: Web Push for new mail (backend push.service.ts). The public key is a var, the private one a secret. */
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  /** Secrets for the MISSIVE_SITES clients: AEGIS_CLIENT_SECRET_<CLIENT_ID>. */
  [secret: `AEGIS_CLIENT_SECRET_${string}`]: string | undefined;
  /**
   * Where rule "webhook" actions may POST: JSON, https origin → the name of
   * the secret holding its HMAC key, which must start with RULE_WEBHOOK_SECRET_
   * to reach the API (rule-webhook.ts in the backend).
   */
  RULE_WEBHOOK_TARGETS?: string;
  [secret: `RULE_WEBHOOK_SECRET_${string}`]: string | undefined;
  /** Bill feed to Bookkeeper's "Bills to review" (backend bill-feed.ts): off unless all four are set. */
  BILL_FEED_ACCOUNTS?: string;
  BOOKKEEPER_URL?: string;
  BOOKKEEPER_BILLS_CLIENT_ID?: string;
  BOOKKEEPER_BILLS_CLIENT_SECRET?: string;
  /**
   * Optional: social inbox webhooks from Meta (src/social.ts). The Meta app's
   * App Secret (checks X-Hub-Signature-256) and the Verify Token set in its
   * webhook settings. /hooks/social/meta answers 503 / 403 until they're set.
   */
  META_APP_SECRET?: string;
  META_VERIFY_TOKEN?: string;
  /** The Meta app's App ID (a var): Facebook Login for connecting Pages, with META_APP_SECRET. */
  META_APP_ID?: string;
  /** Optional: the Graph API version calls are pinned to (backend meta-api.ts has the default). */
  META_GRAPH_VERSION?: string;
  /**
   * Optional var: "1" makes Facebook Login also ask for the Instagram permissions and connect
   * each Page's linked Instagram account (backend meta-api.ts instagramEnabled). Leave unset
   * until the Meta app has the Instagram use case, or Facebook refuses the login's scopes.
   */
  META_INSTAGRAM?: string;
  /**
   * Optional: the social inbox's YouTube channels (backend social/youtube-api.ts). The Google
   * OAuth client of YouTube's own Cloud project (YouTube Data API v3 enabled, scope
   * youtube.force-ssl); its Authorized redirect URI is <APP_URL>/api/v1/social/youtube/callback.
   * YOUTUBE_CLIENT_ID is a var, YOUTUBE_CLIENT_SECRET a secret. "Connect a YouTube channel"
   * answers 400 until both are set.
   */
  YOUTUBE_CLIENT_ID?: string;
  YOUTUBE_CLIENT_SECRET?: string;
  /** Optional: overrides that redirect URI. */
  YOUTUBE_REDIRECT_URI?: string;
  /**
   * Optional: the social inbox's LinkedIn company Pages (backend social/linkedin-api.ts). The
   * LinkedIn app with the Community Management API: LINKEDIN_CLIENT_ID (a var) and
   * LINKEDIN_CLIENT_SECRET (a secret; also answers the webhook challenge and checks
   * X-LI-Signature on /hooks/social/linkedin, which answers 503 until it's set). Its
   * Authorized redirect URL is <APP_URL>/api/v1/social/linkedin/callback.
   * LINKEDIN_APP_ID (a var, the developer application's numeric id) turns on webhook
   * subscriptions; without it comments are polled only.
   */
  LINKEDIN_CLIENT_ID?: string;
  LINKEDIN_CLIENT_SECRET?: string;
  LINKEDIN_APP_ID?: string;
  /** Optional overrides: the redirect URL, the webhook URL subscriptions name, the API version (YYYYMM), the scopes. */
  LINKEDIN_REDIRECT_URI?: string;
  LINKEDIN_WEBHOOK_URL?: string;
  LINKEDIN_API_VERSION?: string;
  LINKEDIN_SCOPES?: string;
  /**
   * Optional: the social inbox's TikTok business accounts (backend social/tiktok-api.ts),
   * comments only. The TikTok API for Business developer app with Accounts API access
   * (TikTok Accounts > Business Comment): TIKTOK_APP_ID (a var) and TIKTOK_APP_SECRET (a
   * secret; also checks TikTok-Signature on /hooks/social/tiktok, which answers 503 until
   * it's set). Its TikTok account holder redirect URL is
   * <APP_URL>/api/v1/social/tiktok/callback/ (TikTok wants the trailing slash).
   * TIKTOK_WEBHOOK_URL (a var, usually <APP_URL>/hooks/social/tiktok) turns on the app's
   * comment webhook subscription; without it comments are polled only.
   */
  TIKTOK_APP_ID?: string;
  TIKTOK_APP_SECRET?: string;
  TIKTOK_WEBHOOK_URL?: string;
  /** Optional overrides: the redirect URL, the authorization URL, the scopes. */
  TIKTOK_REDIRECT_URI?: string;
  TIKTOK_AUTH_URL?: string;
  TIKTOK_SCOPES?: string;
  /** Optional: Argus call tracking for the social platforms (backend social/argus.ts). Off unless all three are set. */
  ARGUS_URL?: string;
  ARGUS_CLIENT_ID?: string;
  ARGUS_CLIENT_SECRET?: string;
}

/** The backend reads which address a request came in on from this (auth/sites.ts). */
const SITE_HEADER = "x-missive-host";

/** The secrets whose names start with `prefix` (AEGIS_CLIENT_SECRET_<CLIENT_ID>, RULE_WEBHOOK_SECRET_<NAME>), for the container. */
function prefixedSecrets(env: Env, prefix: string): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => entry[0].startsWith(prefix) && typeof entry[1] === "string"
    )
  );
}

/** Where FORWARD_UNKNOWN sends a domain's unknown recipients, if anywhere. */
export function forwardFor(forwardUnknown: string | undefined, recipient: string): string | null {
  const domain = recipient.slice(recipient.lastIndexOf("@") + 1).toLowerCase();
  for (const pair of (forwardUnknown ?? "").split(",")) {
    const [d, to] = pair.split("=").map((s) => s?.trim());
    if (d && to && d.toLowerCase() === domain) return to;
  }
  return null;
}

/** The Missive API (Dockerfile.backend). Its settings come from this Worker's vars and secrets. */
export class MissiveApi extends Container<Env> {
  defaultPort = API_PORT;
  // Long enough that someone reading mail doesn't wait for a cold start
  // between clicks; incoming mail wakes it up again.
  sleepAfter = "30m";

  /**
   * Called by the cron with the build the API just reported. A deploy updates
   * this Worker at once, but the container keeps its old image until it stops
   * (and the cron keeps it awake), and a restart soon after a deploy can come
   * back up on the previous image. So it's restarted, with backoff, until it
   * reports this deploy's build (rollout.ts). True when it was stopped.
   */
  async ensureBuild(expected: string, reported: string | null): Promise<boolean> {
    const step = rolloutStep(await this.ctx.storage.get<RolloutState>("rollout"), expected, reported, Date.now());
    if (step.state) await this.ctx.storage.put("rollout", step.state);
    else await this.ctx.storage.delete("rollout");
    if (step.stuck && step.state) {
      console.error("API container still on an old build", {
        expected,
        reported,
        restarts: step.state.restarts,
        minutes: Math.round((Date.now() - step.state.since) / 60_000),
        stuckAfterMinutes: STUCK_AFTER_MS / 60_000,
      });
    }
    if (!step.restart) return false;
    console.log("Restarting the API container for the new build", { expected, reported, restart: step.state?.restarts });
    await this.stop();
    return true;
  }

  constructor(ctx: DurableObjectState<{}>, env: Env) {
    super(ctx, env);
    this.envVars = {
      NODE_ENV: "production",
      PORT: String(API_PORT),
      DATABASE_URL: env.DATABASE_URL,
      APP_URL: env.APP_URL,
      CORS_ORIGIN: env.APP_URL,
      AEGIS_ISSUER: env.AEGIS_ISSUER,
      AEGIS_CLIENT_ID: env.AEGIS_CLIENT_ID,
      AEGIS_CLIENT_SECRET: env.AEGIS_CLIENT_SECRET,
      MISSIVE_SITES: env.MISSIVE_SITES ?? "",
      MISSIVE_ORG_NAMES: env.MISSIVE_ORG_NAMES ?? "",
      ...prefixedSecrets(env, "AEGIS_CLIENT_SECRET_"),
      // Rule webhooks: the allowlist and each target's signing secret.
      RULE_WEBHOOK_TARGETS: env.RULE_WEBHOOK_TARGETS ?? "",
      ...prefixedSecrets(env, "RULE_WEBHOOK_SECRET_"),
      // Bill feed to Bookkeeper (bill-feed.ts).
      BILL_FEED_ACCOUNTS: env.BILL_FEED_ACCOUNTS ?? "",
      BOOKKEEPER_URL: env.BOOKKEEPER_URL ?? "",
      BOOKKEEPER_BILLS_CLIENT_ID: env.BOOKKEEPER_BILLS_CLIENT_ID ?? "",
      BOOKKEEPER_BILLS_CLIENT_SECRET: env.BOOKKEEPER_BILLS_CLIENT_SECRET ?? "",
      SESSION_SECRET: env.SESSION_SECRET,
      INBOUND_SECRET: env.INBOUND_SECRET,
      MISSIVE_DATA_KEY: env.MISSIVE_DATA_KEY,
      ADMIN_TOKEN: env.ADMIN_TOKEN ?? "",
      EDGE_URL: env.APP_URL,
      EDGE_SECRET: env.EDGE_SECRET,
      MISSIVE_ORGANIZER: env.MISSIVE_ORGANIZER ?? "",
      // The organizer and chat assistant use Workers AI through this Worker (ai.ts).
      LM_STUDIO_BASE_URL: `${env.APP_URL}/internal/ai/v1`,
      LM_STUDIO_MODEL: AI_MODEL,
      LM_STUDIO_WRITING_MODEL: WRITING_MODEL,
      LLM_API_KEY: env.EDGE_SECRET,
      ORGANIZER_SINCE: env.ORGANIZER_SINCE ?? "",
      // New mail in connected Gmail/Outlook/IMAP accounts is checked every minute (kept awake by
      // the cron below). A check first asks the provider whether the mailbox changed (Gmail's
      // history id, Outlook's newest ids, IMAP's next UID) and touches the database only if so:
      // checking each account's 50 newest messages row by row every minute is what used up the
      // database's free transfer quota in two days. The organizer, calendars and rules run every 5.
      MAIL_SYNC_INTERVAL_MS: "60000",
      AUTO_SYNC_INTERVAL_MS: "300000",
      GMAIL_CLIENT_ID: env.GMAIL_CLIENT_ID ?? "",
      GMAIL_CLIENT_SECRET: env.GMAIL_CLIENT_SECRET ?? "",
      OUTLOOK_CLIENT_ID: env.OUTLOOK_CLIENT_ID ?? "",
      OUTLOOK_CLIENT_SECRET: env.OUTLOOK_CLIENT_SECRET ?? "",
      OUTLOOK_TENANT: env.OUTLOOK_TENANT ?? "",
      GCAL_CLIENT_ID: env.GCAL_CLIENT_ID ?? "",
      GCAL_CLIENT_SECRET: env.GCAL_CLIENT_SECRET ?? "",
      VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY ?? "",
      VAPID_PRIVATE_KEY: env.VAPID_PRIVATE_KEY ?? "",
      // Social inbox (backend social/): Facebook Login and the Graph API, Argus call tracking.
      META_APP_ID: env.META_APP_ID ?? "",
      META_APP_SECRET: env.META_APP_SECRET ?? "",
      META_GRAPH_VERSION: env.META_GRAPH_VERSION ?? "",
      META_INSTAGRAM: env.META_INSTAGRAM ?? "",
      YOUTUBE_CLIENT_ID: env.YOUTUBE_CLIENT_ID ?? "",
      YOUTUBE_CLIENT_SECRET: env.YOUTUBE_CLIENT_SECRET ?? "",
      YOUTUBE_REDIRECT_URI: env.YOUTUBE_REDIRECT_URI ?? "",
      LINKEDIN_CLIENT_ID: env.LINKEDIN_CLIENT_ID ?? "",
      LINKEDIN_CLIENT_SECRET: env.LINKEDIN_CLIENT_SECRET ?? "",
      LINKEDIN_APP_ID: env.LINKEDIN_APP_ID ?? "",
      LINKEDIN_REDIRECT_URI: env.LINKEDIN_REDIRECT_URI ?? "",
      LINKEDIN_WEBHOOK_URL: env.LINKEDIN_WEBHOOK_URL ?? "",
      LINKEDIN_API_VERSION: env.LINKEDIN_API_VERSION ?? "",
      LINKEDIN_SCOPES: env.LINKEDIN_SCOPES ?? "",
      TIKTOK_APP_ID: env.TIKTOK_APP_ID ?? "",
      TIKTOK_APP_SECRET: env.TIKTOK_APP_SECRET ?? "",
      TIKTOK_WEBHOOK_URL: env.TIKTOK_WEBHOOK_URL ?? "",
      TIKTOK_REDIRECT_URI: env.TIKTOK_REDIRECT_URI ?? "",
      TIKTOK_AUTH_URL: env.TIKTOK_AUTH_URL ?? "",
      TIKTOK_SCOPES: env.TIKTOK_SCOPES ?? "",
      ARGUS_URL: env.ARGUS_URL ?? "",
      ARGUS_CLIENT_ID: env.ARGUS_CLIENT_ID ?? "",
      ARGUS_CLIENT_SECRET: env.ARGUS_CLIENT_SECRET ?? "",
    };
  }
}

const api = (env: Env) => env.API.getByName(INSTANCE);

/** Hands a kept social event to the API, proving it's this Worker like inbound mail does (INBOUND_SECRET). */
const forwardSocial =
  (env: Env): ForwardEvent =>
  (body, id, platform) =>
    api(env).fetch(
      new Request(`${env.APP_URL}/internal/social-events`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${env.INBOUND_SECRET}`,
          "content-type": "application/json",
          "x-social-event-id": id,
          "x-social-platform": platform,
        },
        body,
      })
    );
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function bearerMatches(request: Request, secret: string | undefined): boolean {
  const header = request.headers.get("authorization") ?? "";
  if (!secret || secret.length < 32 || !header.startsWith("Bearer ")) return false;
  const given = new TextEncoder().encode(header.slice(7));
  const expected = new TextEncoder().encode(secret);
  if (given.byteLength !== expected.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < given.byteLength; i++) diff |= given[i]! ^ expected[i]!;
  return diff === 0;
}

type SendRequest = {
  from: { email: string; name?: string };
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text: string;
  html?: string;
  headers?: Record<string, string>;
  /** Files, their content base64 (the API's JSON can't carry bytes). */
  attachments?: { filename: string; type: string; content: string }[];
};

/** Back to bytes for Cloudflare's send (a string there would be sent as the text itself). */
const files = (list: SendRequest["attachments"]): EmailAttachment[] =>
  (list ?? []).map((f) => ({
    disposition: "attachment",
    filename: f.filename,
    type: f.type,
    content: Uint8Array.from(atob(f.content), (c) => c.charCodeAt(0)),
  }));

/**
 * Sends one message for the API. The API has already checked that the
 * signed-in person owns the From mailbox; this only checks it's the API asking.
 */
async function send(request: Request, env: Env): Promise<Response> {
  if (!bearerMatches(request, env.EDGE_SECRET)) return json({ error: "Not allowed" }, 401);
  const mail = (await request.json()) as SendRequest;
  // A domain whose zone is in another Cloudflare account sends through its relay there.
  const relay = forwardFor(env.SEND_RELAYS, mail.from.email);
  if (relay) {
    const response = await fetch(`${relay.replace(/\/+$/, "")}/send`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${env.RELAY_SECRET}` },
      body: JSON.stringify(mail),
    });
    return new Response(response.body, { status: response.status, headers: { "content-type": "application/json" } });
  }
  try {
    const result = await env.EMAIL.send({
      from: mail.from.name ? { email: mail.from.email, name: mail.from.name } : mail.from.email,
      to: mail.to,
      ...(mail.cc?.length ? { cc: mail.cc } : {}),
      ...(mail.bcc?.length ? { bcc: mail.bcc } : {}),
      subject: mail.subject,
      text: mail.text,
      ...(mail.html ? { html: mail.html } : {}),
      ...(mail.headers && Object.keys(mail.headers).length ? { headers: mail.headers } : {}),
      ...(mail.attachments?.length ? { attachments: files(mail.attachments) } : {}),
    });
    return json({ messageId: result.messageId });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, 502);
  }
}

/**
 * The API's answer, or what went wrong before it could answer. Errors from
 * the API itself are JSON with a reason; the containers library answers a
 * container that's starting, restarting or busy with a plain-text 500, which
 * the page could only show as "(500)". Those become JSON with the reason, and
 * go to Workers Logs with the path so they can be traced.
 */
async function apiResponse(path: string, result: Response | unknown): Promise<Response> {
  if (!(result instanceof Response)) {
    const reason = result instanceof Error ? result.message : String(result);
    console.error("API unreachable", { path, reason });
    return json({ error: `Missive's server couldn't be reached (${reason}). Try again in a moment.` }, 503);
  }
  if (result.status < 500 || (result.headers.get("content-type") ?? "").includes("application/json")) return result;
  const text = (await result.text()).slice(0, 300);
  console.error("API error outside the app", { path, status: result.status, text });
  return json({ error: `Missive's server had a problem (${result.status}${text ? `: ${text}` : ""}). Try again in a moment.` }, result.status);
}

/**
 * Wakes the API (or keeps it awake) and returns the build it reports: null
 * from an API too old to say, undefined when it didn't answer.
 */
async function runningBuild(env: Env): Promise<string | null | undefined> {
  const response = await api(env).fetch(new Request(`${env.APP_URL}/api/v1/health`)).catch(() => null);
  if (!response?.ok) return undefined;
  const body = (await response.json().catch(() => null)) as { build?: unknown } | null;
  if (!body) return undefined;
  return typeof body.build === "string" && body.build ? body.build : null;
}

export default {
  /**
   * Every minute (wrangler.jsonc triggers): keeps the API container awake, so
   * its scheduler keeps syncing connected accounts. Asleep, nothing syncs
   * until someone opens the app, and new Gmail mail shows up late.
   * Also retries social webhook events the API hasn't taken yet (src/social.ts).
   */
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    const reported = await runningBuild(env);
    await retryPendingSocial(env, forwardSocial(env)).catch((e: unknown) =>
      console.error("Social event retry pass failed", { reason: e instanceof Error ? e.message : String(e) })
    );
    if (!env.MISSIVE_BUILD || reported === undefined) return;
    // Stopped for being an older build: start the new one now rather than at the next request.
    if (await api(env).ensureBuild(env.MISSIVE_BUILD, reported)) await runningBuild(env);
  },

  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    // Social platforms' webhooks (src/social.ts): verified and kept here, then handed to the API.
    if (url.pathname === "/hooks/social/meta") {
      if (request.method === "GET") return metaHandshake(url, env.META_VERIFY_TOKEN);
      if (request.method === "POST") return metaWebhook(request, env, forwardSocial(env), (p) => ctx.waitUntil(p));
      return json({ error: "Method not allowed" }, 405);
    }
    if (url.pathname === "/hooks/social/linkedin") {
      if (request.method === "GET") return linkedinChallenge(url, env.LINKEDIN_CLIENT_SECRET);
      if (request.method === "POST") return linkedinWebhook(request, env, forwardSocial(env), (p) => ctx.waitUntil(p));
      return json({ error: "Method not allowed" }, 405);
    }
    if (url.pathname === "/hooks/social/tiktok") {
      if (request.method === "POST") return tiktokWebhook(request, env, forwardSocial(env), (p) => ctx.waitUntil(p));
      return json({ error: "Method not allowed" }, 405);
    }
    if (url.pathname.startsWith("/hooks/")) return json({ error: "Not found" }, 404);
    if (url.pathname === "/internal/send" && request.method === "POST") return send(request, env);
    // Mail a relay Worker received for its domain (relay/); 404 tells it to forward or reject.
    if (url.pathname === "/internal/inbound" && request.method === "POST") {
      if (!bearerMatches(request, env.RELAY_SECRET)) return json({ error: "Not allowed" }, 401);
      const known = await deliver(await request.arrayBuffer(), request.headers.get("x-envelope-to") ?? "", request.headers.get("x-envelope-from") ?? "", env);
      return known ? json({ stored: true }) : json({ error: "No such mailbox" }, 404);
    }
    if (url.pathname.startsWith("/internal/ai/")) {
      if (!bearerMatches(request, env.EDGE_SECRET)) return json({ error: "Not allowed" }, 401);
      if (url.pathname === "/internal/ai/v1/chat/completions" && request.method === "POST") return chatCompletions(request, env);
      if (url.pathname === "/internal/ai/usage" && request.method === "GET") return aiUsage(env);
    }
    if (url.pathname.startsWith("/internal/")) return json({ error: "Not found" }, 404);
    // Remote images in mail, fetched for the reader (image-proxy.ts).
    if (url.pathname === "/img" && request.method === "GET") return imageProxy(url, env.EDGE_SECRET);
    // /api/* and /auth/* go to the API; everything else is the web app
    // (run_worker_first in wrangler.jsonc sends only these paths here).
    if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/auth/")) {
      // Set here, never taken from the browser: it picks the Aegis client.
      const forwarded = new Request(request);
      forwarded.headers.set(SITE_HEADER, url.host);
      return apiResponse(url.pathname, await api(env).fetch(forwarded).catch((e: unknown) => e));
    }
    return env.ASSETS.fetch(request);
  },

  /** Mail for a hosted mailbox (Email Routing sends it here). */
  async email(message: ForwardableEmailMessage, env: Env): Promise<void> {
    const raw = await new Response(message.raw).arrayBuffer();
    if (await deliver(raw, message.to, message.from, env)) return;
    const forwardTo = forwardFor(env.FORWARD_UNKNOWN, message.to);
    if (forwardTo) await message.forward(forwardTo);
    else message.setReject("No such mailbox");
  },
} satisfies ExportedHandler<Env>;

/**
 * Mail for a hosted mailbox, from Email Routing or a relay (relay/). It's
 * kept in R2 first, then handed to the API, which files it for the mailbox's
 * owner. False when the address isn't a Missive mailbox or group.
 */
async function deliver(raw: ArrayBuffer, to: string, from: string, env: Env): Promise<boolean> {
  const key = `inbound/${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}.eml`;
  // Stored encrypted, bound to its key, with no addresses in the metadata.
  // Throws (and Email Routing retries later) if the key isn't configured,
  // rather than ever writing mail in the clear.
  const sealed = await DataCipher.fromSecret(env.MISSIVE_DATA_KEY).encryptBytes("system:inbound", key, raw);
  await env.INBOUND.put(key, sealed, {
    httpMetadata: { contentType: "application/octet-stream" },
    customMetadata: { encryption: "mv1", scope: "system:inbound" },
  });
  const response = await api(env).fetch(
    new Request(`${env.APP_URL}/api/v1/inbound`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.INBOUND_SECRET}`,
        "content-type": "message/rfc822",
        "x-envelope-to": to,
        "x-envelope-from": from,
      },
      body: raw,
    })
  );
  if (response.status === 404) {
    await env.INBOUND.delete(key);
    return false;
  }
  // Anything else is our problem, not the sender's: the copy stays in R2
  // (key in the log) and the error makes Email Routing report a failure.
  if (!response.ok) throw new Error(`API refused inbound mail (${response.status}); kept encrypted as ${key}`);
  return true;
}
