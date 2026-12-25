import { Injectable, Logger } from "@nestjs/common";
import { BILL_FEED_RULES, billCandidate, billFeedConfig, shouldSend, type BillFeedConfig } from "./bill-feed";
import { safeError } from "./log-safe";
import { openRows } from "./storage/content-crypto";
import { PostgresService } from "./storage/postgres.service";

/** Mail looked at per run (per user). */
const BATCH = 500;
/** A bill Bookkeeper keeps refusing is given up after this many tries (and logged). */
const MAX_ATTEMPTS = 10;

type Token = { value: string; expiresAt: number };

/**
 * Sends bill-like mail of the BILL_FEED_ACCOUNTS (and, from known providers,
 * BILL_FEED_PROVIDER_ACCOUNTS) mailboxes to Bookkeeper's
 * "Bills to review" (bill-feed.ts). Runs with the scheduler's slow work, after
 * the organizer, as each user; each email is looked at once (table bill_feed).
 */
@Injectable()
export class BillFeedService {
  private readonly logger = new Logger(BillFeedService.name);
  private token: Token | null = null;

  constructor(private readonly pg: PostgresService) {}

  async run(
    config: BillFeedConfig | null = billFeedConfig(),
    fetcher: typeof fetch = fetch
  ): Promise<{ sent: number; skipped: number; failed: number }> {
    const counts = { sent: 0, skipped: 0, failed: 0 };
    if (!config) return counts;
    const { rows } = await this.pg.query(
      `SELECT m.id, m.subject, m.body, m.sender_name, m.sender_address, m.account_email, m.classification,
              m.received_at, m.owner_id, b.status AS feed_status, COALESCE(b.attempts, 0) AS attempts
         FROM missives m
         LEFT JOIN bill_feed b ON b.owner_id = m.owner_id AND b.missive_id = m.id
        WHERE m.channel = 'email' AND m.direction <> 'outbound'
          AND m.received_at >= NOW() - make_interval(days => $1::int)
          AND (b.missive_id IS NULL OR b.status = 'pending' OR (b.status = 'skipped' AND b.rules < $3))
        ORDER BY m.received_at
        LIMIT $2`,
      [config.sinceDays, BATCH, BILL_FEED_RULES]
    );
    if (!rows.length) return counts;
    for (const mail of await openRows("missives", rows)) {
      const bill = shouldSend(config, {
        accountEmail: mail.account_email,
        subject: mail.subject,
        senderAddress: mail.sender_address,
        classification: mail.classification,
      });
      if (!bill) {
        await this.mark(mail.id, "skipped", 0, null);
        counts.skipped++;
        continue;
      }
      const attempts = Number(mail.attempts) + 1;
      try {
        await this.send(
          config,
          billCandidate({
            id: mail.id,
            subject: mail.subject,
            senderName: mail.sender_name,
            senderAddress: mail.sender_address,
            receivedAt: mail.received_at,
            body: mail.body,
          }),
          fetcher
        );
        await this.mark(mail.id, "sent", attempts, null);
        counts.sent++;
      } catch (err) {
        const error = safeError(err).slice(0, 300);
        const gaveUp = attempts >= MAX_ATTEMPTS;
        await this.mark(mail.id, gaveUp ? "failed" : "pending", attempts, error);
        if (gaveUp) this.logger.error(`Bill feed gave up on a message after ${attempts} tries: ${error}`);
        counts.failed++;
      }
    }
    if (counts.sent || counts.failed) this.logger.log(`Bill feed: ${counts.sent} sent, ${counts.failed} not taken yet`);
    return counts;
  }

  private async mark(missiveId: string, status: string, attempts: number, error: string | null) {
    await this.pg.query(
      `INSERT INTO bill_feed (missive_id, status, attempts, last_error, sent_at, rules)
       VALUES ($1, $2, $3, $4, CASE WHEN $2 = 'sent' THEN NOW() END, $5)
       ON CONFLICT (owner_id, missive_id) DO UPDATE SET status = $2, attempts = $3, last_error = $4, rules = $5,
         sent_at = CASE WHEN $2 = 'sent' THEN NOW() ELSE bill_feed.sent_at END, updated_at = NOW()`,
      [missiveId, status, attempts, error, BILL_FEED_RULES]
    );
  }

  private async send(config: BillFeedConfig, body: object, fetcher: typeof fetch) {
    const response = await fetcher(`${config.bookkeeperUrl}/v1/bill-candidates`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${await this.accessToken(config, fetcher)}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    // 201 taken, 200 already taken earlier: both are done.
    if (response.status === 401) this.token = null;
    if (!response.ok) throw new Error(`Bookkeeper answered ${response.status}: ${(await response.text().catch(() => "")).slice(0, 200)}`);
  }

  /** A client-credentials token for Bookkeeper, reused until a minute before it expires. */
  private async accessToken(config: BillFeedConfig, fetcher: typeof fetch): Promise<string> {
    if (this.token && this.token.expiresAt - 60_000 > Date.now()) return this.token.value;
    const response = await fetcher(`${config.issuer}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: config.clientId,
        client_secret: config.clientSecret,
        resource: config.bookkeeperUrl,
        scope: "bookeeper:write",
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Aegis token request answered ${response.status}`);
    const data = (await response.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) throw new Error("Aegis gave no access token");
    this.token = { value: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 300) * 1000 };
    return this.token.value;
  }
}
