import { Injectable } from "@nestjs/common";
import { PostgresService } from "../storage/postgres.service";
import { openForTeam, sealForTeam } from "../data-cipher";
import { requireTeamId } from "../request-context";
import { WEBHOOK_BACKOFF_MS } from "../rule-webhook";
import type { OutboxPayload, SocialActionKind } from "./social-types";

/**
 * social_outbox (migration 039): every reply, comment, DM, hide, delete and
 * like the team sends goes through here, so a platform hiccup is retried and
 * a double click or a retried request sends once (idempotency_key).
 *
 * States: pending (queued or waiting for a retry), sent, failed (gave up
 * after the retries), blocked (a platform rule said no: window closed, the
 * comment was deleted, the account must be reconnected; never retried).
 * Retries follow the rule webhooks' schedule (WEBHOOK_BACKOFF_MS).
 */

export type OutboxState = "pending" | "sent" | "failed" | "blocked";

/** How one attempt ended, as the platform connector reports it. */
export type AttemptOutcome =
  | { ok: true; platformId?: string }
  | { ok: false; kind: "auth" | "rate_limit" | "transient" | "policy" | "invalid"; code?: string; message: string; retryAt?: number };

export const OUTBOX_MAX_ATTEMPTS = WEBHOOK_BACKOFF_MS.length + 1;

/** What follows an attempt: the next state, and when to try again for a retry. */
export function nextOutboxStep(outcome: AttemptOutcome, attempts: number, now = Date.now()): { state: OutboxState; nextAttemptAt?: Date } {
  if (outcome.ok) return { state: "sent" };
  // A rule (or a dropped connection, which needs a person) is never retried.
  if (outcome.kind === "policy" || outcome.kind === "auth" || outcome.kind === "invalid") return { state: "blocked" };
  if (attempts >= OUTBOX_MAX_ATTEMPTS) return { state: "failed" };
  const delay = WEBHOOK_BACKOFF_MS[Math.max(0, attempts - 1)] ?? WEBHOOK_BACKOFF_MS[WEBHOOK_BACKOFF_MS.length - 1]!;
  // A limit that says when it lifts (a daily quota) is waited out rather than retried into.
  const at = Math.max(now + delay, outcome.kind === "rate_limit" && outcome.retryAt ? outcome.retryAt : 0);
  return { state: "pending", nextAttemptAt: new Date(at) };
}

/** A person-facing reason for a blocked or failed send. */
export function outboxReason(outcome: Exclude<AttemptOutcome, { ok: true }>): string {
  switch (outcome.kind) {
    case "auth":
      return "The account needs to be reconnected in Settings before Missive can send for it.";
    case "policy":
      return `The platform didn't allow it: ${outcome.message}`;
    case "invalid":
      return `The platform refused it: ${outcome.message}`;
    case "rate_limit":
      return "The platform is rate-limiting this account; Missive kept retrying and gave up.";
    default:
      return `The platform kept failing: ${outcome.message}`;
  }
}

/** What every send blocked for a reconnect says (also how pre-042 auth blocks are recognised). */
export const AUTH_BLOCK_REASON = outboxReason({ ok: false, kind: "auth", message: "" });

/** An idempotency key: the client's (one per compose), or one derived from what is sent. */
export function idempotencyKey(teamId: string, kind: SocialActionKind, payload: OutboxPayload, clientKey?: string): string {
  if (clientKey && /^[\w-]{8,100}$/.test(clientKey)) return `${teamId}:${clientKey}`;
  // Hide/delete/like are idempotent on the platform anyway; this just keeps the queue from filling with repeats.
  return `${teamId}:${kind}:${payload.targetId}:${payload.hidden ?? ""}:${Date.now()}`;
}

export type OutboxRow = {
  id: string;
  accountId: string;
  threadId: string | null;
  kind: SocialActionKind;
  payload: OutboxPayload;
  state: OutboxState;
  platformId: string | null;
  errorCode: string | null;
  lastError: string | null;
  attempts: number;
  nextAttemptAt: string;
  createdBy: string | null;
  createdAt: string;
};

const rowToOutbox = async (team: string, r: any): Promise<OutboxRow> => ({
  id: r.id,
  accountId: r.social_account_id,
  threadId: r.thread_id,
  kind: r.kind,
  payload: JSON.parse(await openForTeam(team, "social_outbox.payload", r.payload_sealed)),
  state: r.state,
  platformId: r.platform_id,
  errorCode: r.error_code,
  lastError: r.last_error,
  attempts: Number(r.attempts),
  nextAttemptAt: new Date(r.next_attempt_at).toISOString(),
  createdBy: r.created_by,
  createdAt: new Date(r.created_at).toISOString(),
});

@Injectable()
export class SocialOutbox {
  constructor(private readonly pg: PostgresService) {}

  /** Queues an action (or returns the one already queued under the same key). */
  async enqueue(e: { accountId: string; threadId: string | null; kind: SocialActionKind; payload: OutboxPayload; key: string; createdBy: string }): Promise<OutboxRow> {
    const team = requireTeamId();
    const sealed = await sealForTeam(team, "social_outbox.payload", JSON.stringify(e.payload));
    const { rows } = await this.pg.query(
      `INSERT INTO social_outbox (social_account_id, thread_id, kind, payload_sealed, idempotency_key, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (idempotency_key) DO NOTHING RETURNING *`,
      [e.accountId, e.threadId, e.kind, sealed, e.key, e.createdBy],
    );
    if (rows[0]) return rowToOutbox(team, rows[0]);
    const { rows: existing } = await this.pg.query(`SELECT * FROM social_outbox WHERE idempotency_key = $1`, [e.key]);
    if (!existing[0]) throw new Error("That send was already queued by someone else");
    return rowToOutbox(team, existing[0]);
  }

  /** Takes one due item for an attempt (2-minute lease), or null if it isn't due or someone else has it. */
  async claim(id: string): Promise<OutboxRow | null> {
    const team = requireTeamId();
    const { rows } = await this.pg.query(
      `UPDATE social_outbox SET locked_until = NOW() + interval '2 minutes', attempts = attempts + 1, updated_at = NOW()
        WHERE id = $1 AND owner_id = $2 AND state = 'pending' AND next_attempt_at <= NOW()
          AND (locked_until IS NULL OR locked_until < NOW())
        RETURNING *`,
      [id, team],
    );
    return rows[0] ? rowToOutbox(team, rows[0]) : null;
  }

  /** Records how an attempt went. */
  async finish(row: OutboxRow, outcome: AttemptOutcome): Promise<OutboxRow> {
    const team = requireTeamId();
    const step = nextOutboxStep(outcome, row.attempts);
    const { rows } = await this.pg.query(
      `UPDATE social_outbox SET state = $2, platform_id = COALESCE($3, platform_id), error_code = $4, last_error = $5,
              next_attempt_at = COALESCE($6, next_attempt_at), locked_until = NULL, error_kind = $8,
              sent_at = CASE WHEN $2 = 'sent' THEN NOW() ELSE sent_at END, updated_at = NOW()
        WHERE id = $1 AND owner_id = $7 RETURNING *`,
      [
        row.id,
        step.state,
        outcome.ok ? (outcome.platformId ?? null) : null,
        outcome.ok ? null : (outcome.code ?? outcome.kind),
        outcome.ok ? null : step.state === "pending" ? outcome.message.slice(0, 300) : outboxReason(outcome).slice(0, 300),
        step.nextAttemptAt ?? null,
        team,
        outcome.ok ? null : outcome.kind,
      ],
    );
    return rowToOutbox(team, rows[0]);
  }

  /** Ids of the team's items due an attempt. */
  async due(limit = 20): Promise<string[]> {
    const { rows } = await this.pg.query(
      `SELECT id FROM social_outbox WHERE owner_id = $1 AND state = 'pending' AND next_attempt_at <= NOW()
          AND (locked_until IS NULL OR locked_until < NOW()) ORDER BY next_attempt_at LIMIT $2`,
      [requireTeamId(), limit],
    );
    return rows.map((r: any) => r.id);
  }

  /** When the team's earliest pending retry is due (ms), or null. */
  async nextRetryAt(): Promise<number | null> {
    const { rows } = await this.pg.query(`SELECT MIN(next_attempt_at) AS at FROM social_outbox WHERE owner_id = $1 AND state = 'pending'`, [requireTeamId()]);
    return rows[0]?.at ? new Date(rows[0].at).getTime() : null;
  }

  /** The thread's queued, failed and blocked sends (sent ones show as messages). */
  async forThread(threadId: string): Promise<OutboxRow[]> {
    const team = requireTeamId();
    const { rows } = await this.pg.query(
      `SELECT * FROM social_outbox WHERE owner_id = $1 AND thread_id = $2 AND (state <> 'sent' OR updated_at > NOW() - interval '1 minute')
        ORDER BY created_at`,
      [team, threadId],
    );
    return Promise.all(rows.map((r: any) => rowToOutbox(team, r)));
  }

  /** The sent item whose platform id matches an incoming echo: who in the team sent it. */
  async byPlatformId(platformId: string): Promise<OutboxRow | null> {
    const team = requireTeamId();
    const { rows } = await this.pg.query(`SELECT * FROM social_outbox WHERE owner_id = $1 AND platform_id = $2 LIMIT 1`, [team, platformId]);
    return rows[0] ? rowToOutbox(team, rows[0]) : null;
  }

  /** The item queued under an idempotency key (a private reply's fixed key: one per comment). */
  async byKey(key: string): Promise<OutboxRow | null> {
    const team = requireTeamId();
    const { rows } = await this.pg.query(`SELECT * FROM social_outbox WHERE owner_id = $1 AND idempotency_key = $2`, [team, key]);
    return rows[0] ? rowToOutbox(team, rows[0]) : null;
  }

  /**
   * Sends that stopped for a reconnect: they go again once the account is
   * back. Matched by the failure's class (error_kind = 'auth'), not its code:
   * the code is the platform's own (Meta 190, Google invalid_grant, a LinkedIn
   * serviceErrorCode). Rows blocked before error_kind existed (migration 042)
   * are matched by the reason every auth block was given.
   */
  async retryBlockedAuth(accountId: string): Promise<number> {
    const { rowCount } = await this.pg.query(
      `UPDATE social_outbox SET state = 'pending', next_attempt_at = NOW(), error_code = NULL, error_kind = NULL, last_error = NULL, updated_at = NOW()
        WHERE owner_id = $1 AND social_account_id = $2 AND state = 'blocked' AND created_at > NOW() - interval '7 days'
          AND (error_kind = 'auth' OR (error_kind IS NULL AND (error_code = 'auth' OR last_error = $3)))`,
      [requireTeamId(), accountId, AUTH_BLOCK_REASON],
    );
    return rowCount ?? 0;
  }

  async get(id: string): Promise<OutboxRow | null> {
    const team = requireTeamId();
    const { rows } = await this.pg.query(`SELECT * FROM social_outbox WHERE id = $1 AND owner_id = $2`, [id, team]);
    return rows[0] ? rowToOutbox(team, rows[0]) : null;
  }
}
