import { Injectable, Logger } from "@nestjs/common";
import type { Missive, Rule } from "@theaiinc/missive-core";
import { PostgresService } from "./storage/postgres.service";
import { openForOwner, sealForCurrentUser } from "./data-cipher";
import { requireUser } from "./request-context";
import { safeError } from "./log-safe";
import {
  MAX_WEBHOOK_RAW_BYTES,
  WEBHOOK_MAX_MAIL_AGE_MS,
  WEBHOOK_TIMEOUT_MS,
  nextWebhookAttempt,
  resolveWebhook,
  webhookBody,
  webhookHeaders,
} from "./rule-webhook";

/**
 * The raw RFC822 source of a message, as received. A Buffer when the ingest
 * path has it in hand (hosted mail, IMAP), a function when it has to be
 * fetched (Gmail format=raw). Null/undefined: not available for this path.
 */
export type RawSource = Buffer | (() => Promise<Buffer | null>) | null | undefined;

/** Fetches the raw source of an already-stored message, by provider (registered by the sync services). */
export type RawResolver = (missive: Missive) => Promise<Buffer | null>;

const origin = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    return "(bad url)";
  }
};

/**
 * Delivers rule "webhook" actions (see rule-webhook.ts for the contract).
 * A matching message is queued in webhook_deliveries (once per rule and
 * message), sent right away without holding up mail ingest, and retried
 * from the scheduler (deliverDue) until it succeeds or runs out of attempts.
 *
 * Logs carry the message id, rule id, URL origin and HTTP status only:
 * never bodies, addresses or secrets.
 */
@Injectable()
export class WebhookService {
  private readonly logger = new Logger(WebhookService.name);
  private readonly resolvers = new Map<string, RawResolver>();

  /**
   * When the retries this process scheduled are due (ms since epoch), so the
   * scheduler only asks the database for due deliveries when one can be
   * (asking every minute kept it awake). The 0 makes it look once after
   * startup, for retries queued before a restart; it also looks hourly regardless.
   */
  private retryTimes: number[] = [0];

  /** When the earliest scheduled retry is due; Infinity when none is. */
  get nextRetryAt(): number {
    return this.retryTimes.length ? Math.min(...this.retryTimes) : Number.POSITIVE_INFINITY;
  }

  /** The scheduler is looking for every retry due by `now` (deliverDue). */
  takeDueRetries(now: number): void {
    this.retryTimes = this.retryTimes.filter((t) => t > now);
  }

  constructor(private readonly pg: PostgresService) {}

  /** Lets a sync service fetch the raw source of its provider's stored mail (e.g. Gmail). */
  registerRawResolver(provider: string, resolver: RawResolver) {
    this.resolvers.set(provider, resolver);
  }

  /**
   * Queues `missive` for the webhook `url` of `rule` and starts the first
   * attempt in the background. Never throws: mail ingest must not fail
   * because a webhook can't be sent.
   */
  async enqueue(rule: Rule, url: string, missive: Missive, rawSource?: RawSource): Promise<void> {
    const tag = `missive ${missive.id}, rule ${rule.id}, ${origin(url)}`;
    try {
      const target = resolveWebhook(url);
      if (!target.ok) {
        this.logger.warn(`Webhook not sent (${tag}): ${target.error}`);
        return;
      }
      if (missive.direction !== "inbound") return;
      // Only mail that arrives after the rule exists: (re-)evaluating old
      // mail (rule edits, "apply to existing mail") never sends it.
      if (Date.parse(missive.createdAt) < Date.parse(rule.createdAt)) return;
      if (Date.parse(missive.createdAt) - Date.parse(missive.receivedAt) > WEBHOOK_MAX_MAIL_AGE_MS) {
        this.logger.log(`Webhook not sent (${tag}): the message is older than when it was stored`);
        return;
      }

      const { rows: seen } = await this.pg.query(
        "SELECT 1 FROM webhook_deliveries WHERE rule_id = $1 AND missive_id = $2",
        [rule.id, missive.id],
      );
      if (seen.length > 0) return;

      const raw = await this.rawOf(missive, rawSource, tag);
      if (!raw) return;
      if (raw.length > MAX_WEBHOOK_RAW_BYTES) {
        this.logger.warn(`Webhook not sent (${tag}): the raw message is ${raw.length} bytes, over the ${MAX_WEBHOOK_RAW_BYTES}-byte limit`);
        return;
      }

      const { rows } = await this.pg.query(
        `INSERT INTO webhook_deliveries (rule_id, missive_id, url, account_email, received_at, raw)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (owner_id, rule_id, missive_id) DO NOTHING
         RETURNING id`,
        [
          rule.id,
          missive.id,
          target.url.toString(),
          await sealForCurrentUser("webhook_deliveries.account_email", missive.accountEmail ?? ""),
          missive.createdAt,
          await sealForCurrentUser("webhook_deliveries.raw", raw.toString("base64")),
        ],
      );
      if (!rows[0]) return;
      this.logger.log(`Webhook queued (${tag})`);
      // In the background: the caller (mail ingest) carries on now.
      void this.attempt(rows[0].id).catch((e) => this.logger.warn(`Webhook attempt error (${tag}): ${safeError(e)}`));
    } catch (e) {
      this.logger.warn(`Webhook not queued (${tag}): ${safeError(e)}`);
    }
  }

  private async rawOf(missive: Missive, source: RawSource, tag: string): Promise<Buffer | null> {
    try {
      if (Buffer.isBuffer(source)) return source;
      if (typeof source === "function") {
        const raw = await source();
        if (raw) return raw;
      } else {
        const resolver = this.resolvers.get(missive.provider);
        const raw = resolver ? await resolver(missive) : null;
        if (raw) return raw;
      }
    } catch (e) {
      this.logger.warn(`Webhook not sent (${tag}): couldn't fetch the raw message: ${safeError(e)}`);
      return null;
    }
    this.logger.warn(`Webhook not sent (${tag}): the raw message isn't available for ${missive.provider} mail`);
    return null;
  }

  /** Sends the current user's deliveries that are due (the scheduler calls this every minute). */
  async deliverDue(limit = 20): Promise<number> {
    const { rows } = await this.pg.query(
      `SELECT id FROM webhook_deliveries
        WHERE status = 'pending' AND next_attempt_at <= NOW()
          AND (locked_until IS NULL OR locked_until < NOW())
        ORDER BY next_attempt_at LIMIT $1`,
      [limit],
    );
    for (const row of rows) await this.attempt(row.id);
    return rows.length;
  }

  /**
   * One attempt at a delivery, if it is still pending and due and no one
   * else holds it. Re-signed with a fresh timestamp every time.
   */
  async attempt(id: string, fetchImpl: typeof fetch = fetch): Promise<"delivered" | "retry" | "failed" | "cancelled" | "busy"> {
    const owner = requireUser().id;
    const { rows } = await this.pg.query(
      `UPDATE webhook_deliveries
          SET locked_until = NOW() + interval '2 minutes', updated_at = NOW()
        WHERE id = $1 AND status = 'pending' AND next_attempt_at <= NOW()
          AND (locked_until IS NULL OR locked_until < NOW())
        RETURNING *`,
      [id],
    );
    const d = rows[0];
    if (!d) return "busy";
    const tag = `missive ${d.missive_id}, rule ${d.rule_id}, ${origin(d.url)}`;

    // The rule was deleted, or the target is no longer allowed: stop.
    const { rows: rule } = await this.pg.query("SELECT 1 FROM rules WHERE id = $1", [d.rule_id]);
    const target = resolveWebhook(d.url);
    if (!rule.length || !target.ok || !d.raw) {
      const why = !rule.length ? "the rule was deleted" : !target.ok ? target.error : "no raw message";
      await this.finish(id, "cancelled", null, why);
      this.logger.warn(`Webhook cancelled (${tag}): ${why}`);
      return "cancelled";
    }

    const attempts = Number(d.attempts) + 1;
    let status: number | null = null;
    let error: string | null = null;
    try {
      const body = webhookBody({
        missiveId: d.missive_id,
        accountEmail: await openForOwner(owner, "webhook_deliveries.account_email", d.account_email),
        receivedAt: new Date(d.received_at).toISOString(),
        raw: Buffer.from(await openForOwner(owner, "webhook_deliveries.raw", d.raw), "base64"),
      });
      const response = await fetchImpl(target.url, {
        method: "POST",
        headers: webhookHeaders(target.secret, body),
        body,
        // A redirect could lead off the allowlist: it counts as a failure.
        redirect: "manual",
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      });
      status = response.status;
      await response.body?.cancel().catch(() => undefined);
    } catch (e) {
      error = safeError(e);
    }

    if (status !== null && status >= 200 && status < 300) {
      await this.pg.query(
        `UPDATE webhook_deliveries
            SET status = 'delivered', attempts = $2, last_status = $3, last_error = NULL, raw = NULL,
                delivered_at = NOW(), locked_until = NULL, updated_at = NOW()
          WHERE id = $1`,
        [id, attempts, status],
      );
      this.logger.log(`Webhook delivered (${tag}): ${status}, attempt ${attempts}`);
      return "delivered";
    }

    const next = nextWebhookAttempt(attempts);
    const lastError = error ?? `HTTP ${status}`;
    if (!next) {
      await this.pg.query(
        `UPDATE webhook_deliveries
            SET status = 'failed', attempts = $2, last_status = $3, last_error = $4, raw = NULL,
                locked_until = NULL, updated_at = NOW()
          WHERE id = $1`,
        [id, attempts, status, lastError],
      );
      this.logger.warn(`Webhook failed for good (${tag}): ${lastError}, after ${attempts} attempts`);
      return "failed";
    }
    await this.pg.query(
      `UPDATE webhook_deliveries
          SET attempts = $2, last_status = $3, last_error = $4, next_attempt_at = $5,
              locked_until = NULL, updated_at = NOW()
        WHERE id = $1`,
      [id, attempts, status, lastError, next.toISOString()],
    );
    this.retryTimes.push(next.getTime());
    this.logger.warn(`Webhook attempt ${attempts} failed (${tag}): ${lastError}; retrying at ${next.toISOString()}`);
    return "retry";
  }

  private async finish(id: string, status: "cancelled", httpStatus: number | null, why: string) {
    await this.pg.query(
      `UPDATE webhook_deliveries
          SET status = $2, last_status = $3, last_error = $4, raw = NULL, locked_until = NULL, updated_at = NOW()
        WHERE id = $1`,
      [id, status, httpStatus, why],
    );
  }
}
