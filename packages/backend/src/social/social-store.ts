import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import type { Missive, Thread } from "@theaiinc/missive-core";
import { PostgresService } from "../storage/postgres.service";
import { StorageService } from "../storage/storage.service";
import { openRows, seal } from "../storage/content-crypto";
import { openForTeam, sealForTeam } from "../data-cipher";
import { requireTeamId } from "../request-context";
import type { SocialItem, SocialPlatform } from "./social-types";

/**
 * The team inbox's storage for social items. Everything here runs inside
 * runAsTeam (requireTeamId): rows belong to the team and are sealed for it.
 *
 * A social item is stored as the generic thread + missive (so search, read
 * state and attachments work as for mail and chat) plus a social_threads row
 * with what only social needs (account, post, window, team state).
 * Deduplication is the missives unique key (owner, provider, provider message
 * id): a webhook redelivery, the reconciliation poll and our own echo all
 * land on the same row.
 */

const digest = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 26);
/** Ids include the team, so two teams connecting the same platform object never share a row. */
export const socialThreadId = (teamId: string, platform: SocialPlatform, threadKey: string) => `t_${digest(`${teamId}|social|${platform}|${threadKey}`)}`;
export const socialMissiveId = (teamId: string, platform: SocialPlatform, messageId: string) => `m_${digest(`${teamId}|social|${platform}|${messageId}`)}`;

export type SocialAccountRow = {
  id: string;
  platform: SocialPlatform;
  externalId: string;
  displayName: string;
  connectorId: string | null;
  status: "active" | "needs_reauth" | "disabled";
  subscribedAt: string | null;
  webhookExpiresAt: string | null;
  cursorAt: string | null;
  backfilledAt: string | null;
  lastError: string | null;
  state: Record<string, unknown>;
};

export type SocialThreadRow = {
  id: string;
  accountId: string;
  platform: SocialPlatform;
  kind: "comment" | "dm";
  postId: string | null;
  postUrl: string | null;
  postExcerpt: string | null;
  authorExternalId: string | null;
  authorName: string | null;
  lastInboundAt: string | null;
  lastOutboundAt: string | null;
  privateReplyAt: string | null;
  /** Messenger: when the person last read the conversation (everything the account sent before it was seen). */
  peerReadAt: string | null;
  status: "open" | "done";
  hiddenIds: string[];
  likedIds: string[];
  updatedAt: string;
};

export type FiledItem = { missive: Missive; threadId: string; isNew: boolean };

const isoOrNull = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

const rowToAccount = async (r: any): Promise<SocialAccountRow> => ({
  id: r.id,
  platform: r.platform,
  externalId: r.external_id,
  displayName: r.display_name ? await openForTeam(r.owner_id, "social_accounts.display_name", r.display_name) : r.external_id,
  connectorId: r.connector_id,
  status: r.status,
  subscribedAt: isoOrNull(r.subscribed_at),
  webhookExpiresAt: isoOrNull(r.webhook_expires_at),
  cursorAt: isoOrNull(r.cursor_at),
  backfilledAt: isoOrNull(r.backfilled_at),
  lastError: r.last_error ?? null,
  state: r.state ?? {},
});

const rowToSocialThread = (r: any): SocialThreadRow => ({
  id: r.id,
  accountId: r.account_id,
  platform: r.platform,
  kind: r.kind,
  postId: r.post_id,
  postUrl: r.post_url,
  postExcerpt: r.post_excerpt,
  authorExternalId: r.author_external_id,
  authorName: r.author_name,
  lastInboundAt: isoOrNull(r.last_inbound_at),
  lastOutboundAt: isoOrNull(r.last_outbound_at),
  privateReplyAt: isoOrNull(r.private_reply_at),
  peerReadAt: isoOrNull(r.peer_read_at),
  status: r.status,
  hiddenIds: r.hidden_ids ?? [],
  likedIds: r.liked_ids ?? [],
  updatedAt: new Date(r.updated_at).toISOString(),
});

@Injectable()
export class SocialStore {
  constructor(
    private readonly pg: PostgresService,
    private readonly storage: StorageService,
  ) {}

  // ── Accounts ──

  /** Connects (or reconnects) an account to the current team; the routing key (platform, external id) is unique across Missive. */
  async upsertAccount(a: { platform: SocialPlatform; externalId: string; displayName: string; connectorId: string; subscribedAt?: Date | null; webhookExpiresAt?: Date | null }): Promise<SocialAccountRow> {
    const team = requireTeamId();
    const { rows } = await this.pg.query(
      `INSERT INTO social_accounts (platform, external_id, display_name, connector_id, status, subscribed_at, webhook_expires_at)
       VALUES ($1, $2, $3, $4, 'active', $5, $6)
       ON CONFLICT (platform, external_id) DO UPDATE SET
         display_name = EXCLUDED.display_name, connector_id = EXCLUDED.connector_id, status = 'active',
         subscribed_at = EXCLUDED.subscribed_at, webhook_expires_at = EXCLUDED.webhook_expires_at,
         last_error = NULL, updated_at = NOW()
       RETURNING *`,
      [a.platform, a.externalId, await sealForTeam(team, "social_accounts.display_name", a.displayName), a.connectorId, a.subscribedAt ?? null, a.webhookExpiresAt ?? null],
    );
    if (!rows[0]) throw new Error("That account is already connected to another team inbox");
    return rowToAccount(rows[0]);
  }

  async accounts(): Promise<SocialAccountRow[]> {
    const team = requireTeamId();
    const { rows } = await this.pg.query(`SELECT * FROM social_accounts WHERE owner_id = $1 ORDER BY platform, created_at`, [team]);
    return Promise.all(rows.map(rowToAccount));
  }

  async account(id: string): Promise<SocialAccountRow | null> {
    const team = requireTeamId();
    const { rows } = await this.pg.query(`SELECT * FROM social_accounts WHERE id = $1 AND owner_id = $2`, [id, team]);
    return rows[0] ? rowToAccount(rows[0]) : null;
  }

  async accountByExternal(platform: SocialPlatform, externalId: string): Promise<SocialAccountRow | null> {
    const team = requireTeamId();
    const { rows } = await this.pg.query(`SELECT * FROM social_accounts WHERE platform = $1 AND external_id = $2 AND owner_id = $3`, [platform, externalId, team]);
    return rows[0] ? rowToAccount(rows[0]) : null;
  }

  async removeAccount(id: string): Promise<void> {
    await this.pg.query(`DELETE FROM social_accounts WHERE id = $1 AND owner_id = $2`, [id, requireTeamId()]);
  }

  async setAccountStatus(id: string, status: SocialAccountRow["status"], error?: string | null): Promise<void> {
    await this.pg.query(`UPDATE social_accounts SET status = $2, last_error = $3, updated_at = NOW() WHERE id = $1`, [id, status, error?.slice(0, 300) ?? null]);
  }

  async setCursor(id: string, at: Date, backfilled = false): Promise<void> {
    await this.pg.query(
      `UPDATE social_accounts SET cursor_at = $2, backfilled_at = CASE WHEN $3 THEN COALESCE(backfilled_at, NOW()) ELSE backfilled_at END, updated_at = NOW() WHERE id = $1`,
      [id, at, backfilled],
    );
  }

  async mergeState(id: string, patch: Record<string, unknown>): Promise<void> {
    await this.pg.query(`UPDATE social_accounts SET state = state || $2::jsonb, updated_at = NOW() WHERE id = $1`, [id, JSON.stringify(patch)]);
  }

  /**
   * Atomic read-modify-write of an account's state (compare-and-set on the
   * whole JSONB value, retried on a lost race): the poller and the outbox may
   * charge the YouTube quota at the same moment, and neither may lose the
   * other's units. `update` may throw to refuse; nothing is written then.
   */
  async updateState(id: string, update: (state: Record<string, unknown>) => Record<string, unknown> | null): Promise<Record<string, unknown>> {
    for (let attempt = 0; attempt < 20; attempt++) {
      // A lost race waits a little (jittered) so concurrent writers don't collide again in lockstep.
      if (attempt) await new Promise((r) => setTimeout(r, Math.random() * 10 * Math.min(attempt, 5)));
      const { rows } = await this.pg.query(`SELECT state FROM social_accounts WHERE id = $1`, [id]);
      if (!rows[0]) throw new Error("The account isn't connected any more");
      const current: Record<string, unknown> = rows[0].state ?? {};
      const patch = update(current);
      if (!patch) return current;
      const next = { ...current, ...patch };
      const { rows: done } = await this.pg.query(
        `UPDATE social_accounts SET state = $3::jsonb, updated_at = NOW() WHERE id = $1 AND state = $2::jsonb RETURNING state`,
        [id, JSON.stringify(current), JSON.stringify(next)],
      );
      if (done[0]) return done[0].state ?? next;
    }
    throw Object.assign(new Error("The account's state kept changing; try again"), { kind: "transient" });
  }

  async setWebhookExpiry(id: string, subscribedAt: Date | null, expiresAt: Date | null): Promise<void> {
    await this.pg.query(`UPDATE social_accounts SET subscribed_at = $2, webhook_expires_at = $3, updated_at = NOW() WHERE id = $1`, [id, subscribedAt, expiresAt]);
  }

  // ── Items ──

  /**
   * Files one comment or message into its thread. `sentBy`: the team member
   * who sent it from Missive (our own outbound, before or after its echo).
   * Re-filing the same item updates it (an edit, a redelivery) without a duplicate.
   */
  async file(account: SocialAccountRow, item: SocialItem, sentBy?: string | null): Promise<FiledItem> {
    const team = requireTeamId();
    const threadId = socialThreadId(team, item.platform, item.threadKey);
    const id = socialMissiveId(team, item.platform, item.messageId);
    const existing = await this.storage.getMissive(id);
    const now = new Date().toISOString();
    const outbound = item.fromAccount;
    const accountAddress = { name: account.displayName, address: `${item.platform}:${account.externalId}` };
    const author = { name: item.authorName, address: `${item.platform}:${item.authorId}` };
    const missive: Missive = {
      id,
      threadId,
      channel: item.kind === "dm" ? "social" : "comment",
      direction: outbound ? "outbound" : "inbound",
      provider: item.platform,
      providerMessageId: item.messageId,
      subject: item.postExcerpt ?? undefined,
      body: item.text,
      from: outbound ? accountAddress : author,
      to: [outbound ? author : accountAddress],
      // An edit or redelivery keeps whatever read state the team gave it.
      status: existing?.status ?? (outbound ? "read" : "unread"),
      folder: "social",
      accountEmail: account.externalId,
      receivedAt: item.at,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    } as Missive;

    let thread: Thread | null = await this.storage.getThread(threadId);
    const subject = item.kind === "dm" ? item.authorName || "Conversation" : item.postExcerpt || "Comment";
    if (!thread) {
      thread = {
        id: threadId,
        provider: item.platform,
        providerThreadId: item.threadKey,
        subject,
        participants: [],
        messageCount: 0,
        missiveIds: [],
        lastActivityAt: item.at,
        createdAt: now,
        updatedAt: now,
      } as Thread;
      await this.storage.saveThread(thread);
    }
    await this.storage.saveMissive(missive);
    if (sentBy) await this.pg.query(`UPDATE missives SET sent_by_user = $2 WHERE id = $1 AND sent_by_user IS NULL`, [id, sentBy]);
    if (!thread.missiveIds.includes(id)) thread.missiveIds.push(id);
    thread.messageCount = thread.missiveIds.length;
    if (item.at > thread.lastActivityAt) thread.lastActivityAt = item.at;
    await this.storage.saveThread(thread);

    await this.pg.query(
      `INSERT INTO social_threads (id, account_id, platform, kind, post_id, post_url, post_excerpt, author_external_id, author_name, last_inbound_at, last_outbound_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (owner_id, id) DO UPDATE SET
         post_url = COALESCE(EXCLUDED.post_url, social_threads.post_url),
         post_excerpt = COALESCE(EXCLUDED.post_excerpt, social_threads.post_excerpt),
         author_external_id = COALESCE(social_threads.author_external_id, EXCLUDED.author_external_id),
         author_name = COALESCE(social_threads.author_name, EXCLUDED.author_name),
         last_inbound_at = GREATEST(social_threads.last_inbound_at, EXCLUDED.last_inbound_at),
         last_outbound_at = GREATEST(social_threads.last_outbound_at, EXCLUDED.last_outbound_at),
         -- Something new from the other side reopens a thread the team closed.
         status = CASE WHEN EXCLUDED.last_inbound_at > COALESCE(social_threads.last_inbound_at, 'epoch') AND $12 THEN 'open' ELSE social_threads.status END,
         updated_at = NOW()`,
      [
        threadId,
        account.id,
        item.platform,
        item.kind,
        item.postId ?? null,
        item.postUrl ?? null,
        await seal("social_threads", "post_excerpt", item.postExcerpt ?? null),
        // The thread's other side: the first commenter that isn't us (or whom our own first message went to).
        outbound ? (item.counterpartId ?? null) : item.authorId,
        await seal("social_threads", "author_name", (outbound ? item.counterpartName : item.authorName) ?? null),
        outbound ? null : item.at,
        outbound ? item.at : null,
        !existing,
      ],
    );
    return { missive, threadId, isNew: !existing };
  }

  /** The platform says a comment was deleted: it stays in the thread's history, marked deleted. */
  async markRemoved(platform: SocialPlatform, messageId: string): Promise<string | null> {
    const id = socialMissiveId(requireTeamId(), platform, messageId);
    const { rows } = await this.pg.query(`UPDATE missives SET status = 'deleted', updated_at = NOW() WHERE id = $1 RETURNING thread_id`, [id]);
    return rows[0]?.thread_id ?? null;
  }

  /** Records a comment hidden or shown again (by us here, or on the platform). */
  async markHidden(platform: SocialPlatform, messageId: string, hidden: boolean): Promise<void> {
    const id = socialMissiveId(requireTeamId(), platform, messageId);
    const { rows } = await this.pg.query(`SELECT thread_id FROM missives WHERE id = $1`, [id]);
    if (!rows[0]) return;
    await this.pg.query(
      hidden
        ? `UPDATE social_threads SET hidden_ids = array_append(array_remove(hidden_ids, $2), $2), updated_at = NOW() WHERE id = $1`
        : `UPDATE social_threads SET hidden_ids = array_remove(hidden_ids, $2), updated_at = NOW() WHERE id = $1`,
      [rows[0].thread_id, messageId],
    );
  }

  async markLiked(threadId: string, messageId: string): Promise<void> {
    await this.pg.query(`UPDATE social_threads SET liked_ids = array_append(array_remove(liked_ids, $2), $2), updated_at = NOW() WHERE id = $1`, [threadId, messageId]);
  }

  /** Messenger message_reads: the person has seen what the account sent up to `at`. */
  async markPeerRead(platform: SocialPlatform, threadKey: string, at: string): Promise<boolean> {
    const { rowCount } = await this.pg.query(
      `UPDATE social_threads SET peer_read_at = GREATEST(peer_read_at, $2::timestamptz) WHERE id = $1 AND owner_id = $3`,
      [socialThreadId(requireTeamId(), platform, threadKey), at, requireTeamId()],
    );
    return (rowCount ?? 0) > 0;
  }

  /** Records who in the team sent an outbound message filed before its send finished (an early echo). */
  async setSentBy(platform: SocialPlatform, messageId: string, userId: string): Promise<boolean> {
    const { rowCount } = await this.pg.query(`UPDATE missives SET sent_by_user = $2 WHERE id = $1 AND sent_by_user IS NULL`, [
      socialMissiveId(requireTeamId(), platform, messageId),
      userId,
    ]);
    return (rowCount ?? 0) > 0;
  }

  async markPrivateReplied(threadId: string): Promise<void> {
    await this.pg.query(`UPDATE social_threads SET private_reply_at = NOW(), updated_at = NOW() WHERE id = $1`, [threadId]);
  }

  // ── Threads, for the inbox ──

  async socialThread(id: string): Promise<SocialThreadRow | null> {
    const { rows } = await this.pg.query(`SELECT * FROM social_threads WHERE id = $1 AND owner_id = $2`, [id, requireTeamId()]);
    return rows[0] ? rowToSocialThread((await openRows("social_threads", rows))[0]) : null;
  }

  /** The team's threads, newest activity first (open ones unless `status` says otherwise). */
  async socialThreads(opts: { status?: "open" | "done" | "all"; accountId?: string; limit?: number } = {}): Promise<SocialThreadRow[]> {
    const params: unknown[] = [requireTeamId()];
    const where = ["owner_id = $1"];
    if (opts.status && opts.status !== "all") where.push(`status = $${params.push(opts.status)}`);
    if (opts.accountId) where.push(`account_id = $${params.push(opts.accountId)}`);
    const { rows } = await this.pg.query(
      `SELECT * FROM social_threads WHERE ${where.join(" AND ")} ORDER BY updated_at DESC LIMIT $${params.push(Math.min(opts.limit ?? 200, 500))}`,
      params,
    );
    return (await openRows("social_threads", rows)).map(rowToSocialThread);
  }

  async setThreadStatus(id: string, status: "open" | "done"): Promise<void> {
    await this.pg.query(`UPDATE social_threads SET status = $2, updated_at = NOW() WHERE id = $1`, [id, status]);
  }

  /** Each thread's newest message and unread count. */
  async latest(threadIds: string[]): Promise<Map<string, { latest: Missive; unread: number }>> {
    if (!threadIds.length) return new Map();
    const { rows: latest } = await this.pg.query(
      `SELECT DISTINCT ON (thread_id) id, thread_id FROM missives WHERE thread_id = ANY($1::text[]) ORDER BY thread_id, received_at DESC`,
      [threadIds],
    );
    const { rows: counts } = await this.pg.query(
      `SELECT thread_id, COUNT(*) FILTER (WHERE status = 'unread')::int AS unread FROM missives WHERE thread_id = ANY($1::text[]) GROUP BY thread_id`,
      [threadIds],
    );
    const unread = new Map(counts.map((r: any) => [r.thread_id as string, Number(r.unread)]));
    const missives = await this.storage.listByIds(latest.map((r: any) => r.id));
    return new Map(missives.map((m) => [m.threadId, { latest: m, unread: unread.get(m.threadId) ?? 0 }]));
  }

  /** Who sent each of these outbound messages from Missive. */
  async sentBy(missiveIds: string[]): Promise<Map<string, string>> {
    if (!missiveIds.length) return new Map();
    const { rows } = await this.pg.query(`SELECT id, sent_by_user FROM missives WHERE id = ANY($1::text[]) AND sent_by_user IS NOT NULL`, [missiveIds]);
    return new Map(rows.map((r: any) => [r.id, r.sent_by_user]));
  }

  // ── Assignment and notes ──

  async assignments(threadIds: string[]): Promise<Map<string, { assigneeId: string | null; assignedBy: string | null; at: string }>> {
    if (!threadIds.length) return new Map();
    const { rows } = await this.pg.query(`SELECT * FROM thread_assignments WHERE thread_id = ANY($1::text[]) AND owner_id = $2`, [threadIds, requireTeamId()]);
    return new Map(rows.map((r: any) => [r.thread_id, { assigneeId: r.assignee_id, assignedBy: r.assigned_by, at: new Date(r.assigned_at).toISOString() }]));
  }

  async assign(threadId: string, assigneeId: string | null, by: string): Promise<void> {
    if (!assigneeId) {
      await this.pg.query(`DELETE FROM thread_assignments WHERE thread_id = $1 AND owner_id = $2`, [threadId, requireTeamId()]);
      return;
    }
    await this.pg.query(
      `INSERT INTO thread_assignments (thread_id, assignee_id, assigned_by) VALUES ($1, $2, $3)
       ON CONFLICT (owner_id, thread_id) DO UPDATE SET assignee_id = EXCLUDED.assignee_id, assigned_by = EXCLUDED.assigned_by, assigned_at = NOW()`,
      [threadId, assigneeId, by],
    );
  }

  async notes(threadId: string): Promise<{ id: string; authorId: string | null; body: string; at: string }[]> {
    const team = requireTeamId();
    const { rows } = await this.pg.query(`SELECT * FROM thread_notes WHERE thread_id = $1 AND owner_id = $2 ORDER BY created_at`, [threadId, team]);
    return Promise.all(
      rows.map(async (r: any) => ({
        id: r.id,
        authorId: r.author_id,
        body: await openForTeam(team, "thread_notes.body", r.body_sealed),
        at: new Date(r.created_at).toISOString(),
      })),
    );
  }

  async addNote(threadId: string, authorId: string, body: string): Promise<void> {
    const team = requireTeamId();
    await this.pg.query(`INSERT INTO thread_notes (thread_id, author_id, body_sealed) VALUES ($1, $2, $3)`, [threadId, authorId, await sealForTeam(team, "thread_notes.body", body)]);
  }
}
