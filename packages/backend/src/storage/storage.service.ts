import { Injectable } from "@nestjs/common";
import { hasSearchOperators, parseSearch } from "@theaiinc/missive-core";
import { createHash } from "node:crypto";
import { PostgresService } from "./postgres.service";
import { currentUser } from "../request-context";
import { noteActivity } from "../activity";
import { openRow, openRows, seal, sealJson } from "./content-crypto";
import type {
  Missive,
  Thread,
  SearchQuery,
  SearchResult,
  Folder,
} from "@theaiinc/missive-core";

/**
 * Every missives column except body_html and headers. body_html is ~90% of a
 * row (36 KB of ~40 KB on average), and only the detail views render it, so
 * lists, search, recents and background jobs select these instead of *.
 * Selecting * everywhere shipped full HTML bodies on every inbox page, search
 * and sync pass, which is what used up the database's transfer quota.
 */
/** The body sync stores when a message came in without one. */
export const NO_CONTENT_BODY = "(no content)";
/** Longest a sealed "(no content)" can be; longer bodies are real ones. */
const PLACEHOLDER_BODY_MAX_BYTES = 512;

/** A file on a message as it arrives (from a provider, or attached in Compose). */
export type IncomingAttachment = {
  filename: string;
  mimeType: string;
  content: Buffer;
};
export type AttachmentInfo = {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
};
/** Larger files aren't kept (Gmail and Cloudflare cap a whole message at 25 MB). */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export const MISSIVE_LIST_COLUMNS = `id, thread_id, channel, direction, provider, provider_message_id,
  subject, body, summary, sender_name, sender_address, recipients, cc, bcc, attachments,
  status, classification, entity_ids, received_at, created_at, updated_at, account_email,
  folder, rules_evaluated_at, organizations, projects, owner_id`;

/**
 * Decrypted, lowercased text of one message, for search. `stamp` is when the
 * row last changed and how many files it has: files can arrive after the
 * message (attachments backfill) without changing the row.
 */
/** What typed letters find (StorageService.suggest). */
export interface SearchSuggestions {
  people: { name?: string; address: string; from: number; to: number }[];
  subjects: { subject: string; count: number }[];
  files: { name: string; count: number }[];
  categories: { name: string; count: number }[];
}

type SearchEntry = { stamp: string; text: string; from: string; to: string[]; subject: string; shownSubject: string; files: string[]; shownFrom: string; shownTo: string[] };
/** Shared by every user; keys are owner_id:message id. */
const searchCache = new Map<string, SearchEntry>();
/** ~4 KB a message: about 200 MB at most before it starts over. */
const SEARCH_CACHE_MAX = 50_000;

function toSearchEntry(r: any, stamp: string, files: string[] = []): SearchEntry {
  let recipients: unknown = r.recipients;
  if (typeof recipients === "string") {
    try {
      recipients = JSON.parse(recipients);
    } catch {}
  }
  const to = Array.isArray(recipients)
    ? recipients
        .map((x: any) => String(x?.address ?? x ?? "").toLowerCase())
        .filter(Boolean)
    : [];
  const names = Array.isArray(recipients)
    ? recipients.map((x: any) => String(x?.name ?? "")).join(" ")
    : String(recipients ?? "");
  // Free text matches who it's from and to as well as subject and body
  // ("byteplus" finds mail from BytePlus <noreply@byteplus.com>), and the
  // names of its files ("contract.pdf").
  const text = [r.subject, r.body, r.sender_name, r.sender_address, names, to.join(" "), ...files]
    .map((v) => String(v ?? ""))
    .join("\n")
    .toLowerCase();
  // The from and to filters take a name as well as an address.
  const shown = (name: unknown, address: unknown) => `${name ?? ""} <${address ?? ""}>`;
  const person = (name: unknown, address: unknown) => shown(name, address).toLowerCase();
  const shownTo = Array.isArray(recipients)
    ? recipients.map((x: any) => shown(x?.name, x?.address ?? (typeof x === "string" ? x : "")))
    : [];
  return {
    stamp,
    text,
    subject: String(r.subject ?? "").toLowerCase(),
    shownSubject: String(r.subject ?? ""),
    shownFrom: shown(r.sender_name, r.sender_address),
    shownTo,
    files,
    from: person(r.sender_name, r.sender_address),
    to: Array.isArray(recipients) ? recipients.map((x: any) => person(x?.name, x?.address ?? (typeof x === "string" ? x : ""))) : [],
  };
}

@Injectable()
export class StorageService {
  constructor(private readonly pg: PostgresService) {}

  // ── Missives ──

  async getMissive(id: string): Promise<Missive | null> {
    const { rows } = await this.pg.query(
      `SELECT * FROM missives WHERE id = $1`,
      [id],
    );
    if (rows.length === 0) return null;
    return rowToMissive(await openRow("missives", rows[0]));
  }

  /** Existence only — for sync, which checks every listed message each run. */
  async missiveExists(id: string): Promise<boolean> {
    const { rows } = await this.pg.query(
      `SELECT 1 FROM missives WHERE id = $1 LIMIT 1`,
      [id],
    );
    return rows.length > 0;
  }

  /** Which of these messages are stored, in one query (sync checks a whole listing at once). */
  async existingMissiveIds(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const { rows } = await this.pg.query(
      `SELECT id FROM missives WHERE id = ANY($1::text[])`,
      [ids],
    );
    return new Set(rows.map((r: any) => r.id as string));
  }

  /**
   * Which of these messages are stored with a body too long to be the
   * "(no content)" placeholder: sync has nothing to do for them. The rest
   * (new, or maybe empty) go through getMissiveSyncState one by one.
   */
  async settledMissiveIds(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const { rows } = await this.pg.query(
      `SELECT id FROM missives WHERE id = ANY($1::text[])
          AND body IS NOT NULL AND octet_length(body) > ${PLACEHOLDER_BODY_MAX_BYTES}`,
      [ids],
    );
    return new Set(rows.map((r: any) => r.id as string));
  }

  /**
   * What sync needs about a stored message: whether its body is the
   * "(no content)" placeholder to repair, and its read status (kept through
   * the repair). Null when not stored.
   *
   * Sync asks this for every listed message on every run (once a minute in
   * production), so it transfers as little as it can. The body is sealed,
   * so SQL can't compare it, but a sealed placeholder is always short: only
   * bodies short enough to be one are fetched and opened. Fetching whole
   * rows here, HTML bodies included, used up the database's transfer quota.
   */
  async getMissiveSyncState(
    id: string,
  ): Promise<{ status: Missive["status"]; needsBodyRepair: boolean } | null> {
    const { rows } = await this.pg.query(
      `SELECT id, status, owner_id,
              CASE WHEN body IS NULL OR octet_length(body) <= ${PLACEHOLDER_BODY_MAX_BYTES} THEN body END AS body,
              body IS NULL OR octet_length(body) <= ${PLACEHOLDER_BODY_MAX_BYTES} AS body_is_short
         FROM missives WHERE id = $1`,
      [id],
    );
    if (rows.length === 0) return null;
    if (!rows[0].body_is_short)
      return { status: rows[0].status, needsBodyRepair: false };
    const row = await openRow("missives", rows[0]);
    return {
      status: row.status,
      needsBodyRepair: !row.body || row.body === NO_CONTENT_BODY,
    };
  }

  async saveMissive(missive: Missive): Promise<void> {
    // New mail (or a chat message): the organizer and rules follow up soon (activity.ts).
    noteActivity();
    await this.pg.query(
      `INSERT INTO missives (
        id, thread_id, channel, direction, provider, provider_message_id,
        subject, body, body_html, sender_name, sender_address, recipients, status,
        classification, account_email, folder, received_at, reply_to, cc_list, bcc_list, created_at, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,NOW(),NOW())
      ON CONFLICT (owner_id, provider, provider_message_id) DO UPDATE SET
        body = EXCLUDED.body,
        reply_to = COALESCE(EXCLUDED.reply_to, missives.reply_to),
        cc_list = COALESCE(EXCLUDED.cc_list, missives.cc_list),
        bcc_list = COALESCE(EXCLUDED.bcc_list, missives.bcc_list),
        body_html = EXCLUDED.body_html,
        status = EXCLUDED.status,
        updated_at = NOW()`,
      [
        missive.id,
        missive.threadId,
        missive.channel,
        missive.direction,
        missive.provider,
        missive.providerMessageId,
        await seal("missives", "subject", missive.subject),
        await seal("missives", "body", missive.body),
        await seal("missives", "body_html", missive.bodyHtml),
        await seal("missives", "sender_name", missive.from.name),
        await seal("missives", "sender_address", missive.from.address),
        await sealJson("missives", "recipients", missive.to),
        missive.status,
        missive.classification ?? null,
        await seal("missives", "account_email", missive.accountEmail),
        missive.folder ?? "inbox",
        missive.receivedAt,
        missive.replyTo?.length
          ? await seal("missives", "reply_to", JSON.stringify(missive.replyTo))
          : null,
        missive.cc?.length
          ? await seal("missives", "cc_list", JSON.stringify(missive.cc))
          : null,
        missive.bcc?.length
          ? await seal("missives", "bcc_list", JSON.stringify(missive.bcc))
          : null,
      ],
    );
  }

  async getThreadMissives(threadId: string): Promise<Missive[]> {
    const { rows } = await this.pg.query(
      `SELECT * FROM missives WHERE thread_id = $1 ORDER BY received_at DESC`,
      [threadId],
    );
    const missives = (await openRows("missives", rows)).map(rowToMissive);
    const files = await this.listAttachments(missives.map((m) => m.id));
    for (const m of missives) {
      const own = files
        .filter((f) => f.missiveId === m.id)
        .map(({ missiveId: _, ...f }) => f);
      if (own.length) m.attachments = own;
    }
    return missives;
  }

  /**
   * Chat conversations (Telegram, Discord, ...): the newest message of each,
   * with how many are unread, newest conversation first.
   */
  async chatConversations(limit = 100): Promise<{ latest: Missive; unread: number }[]> {
    const { rows: latest } = await this.pg.query(
      `SELECT DISTINCT ON (thread_id) id, thread_id FROM missives
        WHERE channel = 'chat' AND status <> 'deleted'
        ORDER BY thread_id, received_at DESC`,
    );
    const { rows: counts } = await this.pg.query(
      `SELECT thread_id, COUNT(*) FILTER (WHERE status = 'unread')::int AS unread FROM missives
        WHERE channel = 'chat' GROUP BY thread_id`,
    );
    const unread = new Map(counts.map((r: any) => [r.thread_id as string, Number(r.unread)]));
    const missives = await this.listByIds(latest.map((r: any) => r.id as string));
    return missives
      .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))
      .slice(0, limit)
      .map((m) => ({ latest: m, unread: unread.get(m.threadId) ?? 0 }));
  }

  // ── Attachments (migration 031) ──

  /**
   * Keeps a message's files. Ids come from the message, position and name, so
   * syncing the same message again stores nothing new.
   */
  async saveAttachments(
    missiveId: string,
    files: IncomingAttachment[],
  ): Promise<void> {
    for (const [i, f] of files.entries()) {
      if (f.content.length > MAX_ATTACHMENT_BYTES) continue;
      const id = `a_${createHash("sha256").update(`${missiveId}|${i}|${f.filename}`).digest("hex").slice(0, 26)}`;
      await this.pg.query(
        `INSERT INTO attachments (id, missive_id, filename, mime_type, size, content)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (owner_id, id) DO NOTHING`,
        [
          id,
          missiveId,
          await seal("attachments", "filename", f.filename || "attachment"),
          f.mimeType || "application/octet-stream",
          f.content.length,
          await seal("attachments", "content", f.content.toString("base64")),
        ],
      );
    }
  }

  /** The files on these messages, without their content. */
  async listAttachments(
    missiveIds: string[],
  ): Promise<(AttachmentInfo & { missiveId: string })[]> {
    if (!missiveIds.length) return [];
    const { rows } = await this.pg.query(
      // owner_id: openRows needs it to pick the key for the encrypted file names.
      `SELECT id, owner_id, missive_id, filename, mime_type, size FROM attachments WHERE missive_id = ANY($1) ORDER BY id`,
      [missiveIds],
    );
    return (await openRows("attachments", rows)).map((r) => ({
      id: r.id,
      missiveId: r.missive_id,
      filename: r.filename,
      mimeType: r.mime_type,
      size: r.size,
    }));
  }

  /** One file with its content, or null when it isn't the current user's. */
  async getAttachment(
    id: string,
  ): Promise<(AttachmentInfo & { missiveId: string; content: Buffer }) | null> {
    const { rows } = await this.pg.query(
      `SELECT * FROM attachments WHERE id = $1`,
      [id],
    );
    if (!rows.length) return null;
    const r = await openRow("attachments", rows[0]);
    return {
      id: r.id,
      missiveId: r.missive_id,
      filename: r.filename,
      mimeType: r.mime_type,
      size: r.size,
      content: Buffer.from(r.content, "base64"),
    };
  }

  /**
   * Mail stored after `since`. The open app (and the desktop app, for its
   * notifications) asks this every 30 seconds, nearly always to hear "nothing":
   * once the database said nothing came after some time, a later `since` gets
   * the same answer from memory until anything is written.
   */
  async getRecentMissives(since: string, limit = 10): Promise<Missive[]> {
    const after = Date.parse(since);
    const who = currentUser()?.id ?? "-";
    const version = this.pg.dataVersion ?? NaN;
    const quiet = this.quietSince.get(who);
    if (quiet && quiet.version === version && Number.isFinite(after) && after >= quiet.since) return [];
    const { rows } = await this.pg.query(
      `SELECT ${MISSIVE_LIST_COLUMNS} FROM missives WHERE created_at > $1 ORDER BY created_at DESC LIMIT $2`,
      [since, limit],
    );
    if (rows.length === 0 && Number.isFinite(after)) {
      if (this.quietSince.size > 1000) this.quietSince.clear();
      this.quietSince.set(who, { version, since: after });
    }
    return (await openRows("missives", rows)).map(rowToMissive);
  }

  /** Per user: getRecentMissives found nothing after `since` at this data version. */
  private readonly quietSince = new Map<string, { version: number; since: number }>();

  // ── Threads ──

  async getThread(id: string): Promise<Thread | null> {
    const { rows } = await this.pg.query(
      `SELECT * FROM threads WHERE id = $1`,
      [id],
    );
    if (rows.length === 0) return null;
    return rowToThread(await openRow("threads", rows[0]));
  }

  /** Gives a thread a new subject (saveThread keeps the first one, which email relies on). */
  async renameThread(id: string, subject: string): Promise<void> {
    await this.pg.query(`UPDATE threads SET subject = $2, updated_at = NOW() WHERE id = $1`, [
      id,
      await seal("threads", "subject", subject),
    ]);
  }

  /** These threads, in the order asked for (missing ones left out). */
  async getThreads(ids: string[]): Promise<Thread[]> {
    if (ids.length === 0) return [];
    const { rows } = await this.pg.query(
      `SELECT * FROM threads WHERE id = ANY($1::text[])`,
      [ids],
    );
    const byId = new Map(
      (await openRows("threads", rows)).map((r: any) => [r.id, rowToThread(r)]),
    );
    return ids.map((id) => byId.get(id)).filter((t): t is Thread => !!t);
  }

  async saveThread(thread: Thread): Promise<void> {
    await this.pg.query(
      `INSERT INTO threads (
        id, provider, provider_thread_id, subject, participants,
        message_count, missive_ids, last_activity_at, created_at, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW(),NOW())
      ON CONFLICT (id) DO UPDATE SET
        message_count = EXCLUDED.message_count,
        missive_ids = EXCLUDED.missive_ids,
        last_activity_at = EXCLUDED.last_activity_at,
        updated_at = NOW()`,
      [
        thread.id,
        thread.provider,
        thread.providerThreadId,
        await seal("threads", "subject", thread.subject),
        JSON.stringify(thread.participants),
        thread.messageCount,
        `{${thread.missiveIds.join(",")}}`,
        thread.lastActivityAt,
      ],
    );
  }

  // ── Search ──

  async search(input: SearchQuery): Promise<SearchResult> {
    // Operators typed in the box (from:, subject:, has:attachment, ...) become filters.
    const parsed = parseSearch(input.query ?? "");
    const query: SearchQuery = {
      ...input,
      query: parsed.text,
      folder: parsed.folder ?? input.folder,
      status: parsed.status ?? input.status,
      after: parsed.after ?? input.after,
      before: parsed.before ? `${parsed.before}T00:00:00Z` : input.before,
    };
    const ops = hasSearchOperators(parsed) ? parsed : undefined;
    const conditions: string[] = [];
    const params: any[] = [];
    let idx = 1;

    if (query.folder) {
      conditions.push(`folder = $${idx}`);
      params.push(query.folder);
      idx++;
    }
    if (query.status) {
      conditions.push(`status = $${idx}`);
      params.push(query.status);
      idx++;
    }

    // Body, subject and sender are encrypted, so the database can't match
    // them: those filters run below, on the decrypted rows.
    if (query.channel) {
      conditions.push(`channel = $${idx}`);
      params.push(query.channel);
      idx++;
    }
    if (query.provider) {
      conditions.push(`provider = $${idx}`);
      params.push(query.provider);
      idx++;
    }

    if (query.after) {
      conditions.push(`received_at >= $${idx}`);
      params.push(query.after);
      idx++;
    }
    if (query.before) {
      conditions.push(`received_at <= $${idx}`);
      params.push(query.before);
      idx++;
    }
    if (query.organization) {
      conditions.push(`$${idx} = ANY(organizations)`);
      params.push(query.organization);
      idx++;
    }
    if (query.project) {
      conditions.push(`$${idx} = ANY(projects)`);
      params.push(query.project);
      idx++;
    }

    const where =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;

    let missives: Missive[];
    let total: number;
    const text = query.query?.trim().toLowerCase();
    const from = query.from?.trim().toLowerCase();
    const to = query.to?.trim().toLowerCase();
    if (text || from || to || ops) {
      // Content columns are encrypted, so the database can't match them.
      // SQL narrows by folder, channel, dates, ... (cheap: ids only), and the
      // text is matched against the decrypted search index, which only has to
      // decrypt messages it hasn't seen yet. With no folder given, search
      // spans every folder but Spam and deleted mail.
      const scope = query.folder
        ? where
        : `${where ? `${where} AND` : "WHERE"} folder <> 'spam' AND status <> 'deleted'`;
      const candidates = await this.searchIndex(scope, params);
      const all = (want: string[], has: (v: string) => boolean) => want.every(has);
      const matches = candidates.filter(
        (c) =>
          (!text || text.split(/\s+/).every((w) => c.entry.text.includes(w))) &&
          (!from || c.entry.from.includes(from)) &&
          (!to || c.entry.to.some((address) => address.includes(to))) &&
          (!ops ||
            (all(ops.from, (v) => c.entry.from.includes(v)) &&
              all(ops.to, (v) => c.entry.to.some((t) => t.includes(v))) &&
              all(ops.subject, (v) => c.entry.subject.includes(v)) &&
              all(ops.body, (v) => c.entry.text.includes(v)) &&
              all(ops.filename, (v) => c.entry.files.some((f) => f.toLowerCase().includes(v))) &&
              (!ops.hasAttachment || c.files > 0) &&
              all(ops.category, (v) => (c.classification ?? "").toLowerCase() === v))),
      );
      total = matches.length;
      missives = await this.listByIds(
        matches.slice(offset, offset + limit).map((c) => c.id),
      );
    } else {
      const countRes = await this.pg.query(
        `SELECT COUNT(*) FROM missives ${where}`,
        params,
      );
      total = parseInt(countRes.rows[0].count, 10);
      const dataRes = await this.pg.query(
        `SELECT ${MISSIVE_LIST_COLUMNS} FROM missives ${where} ORDER BY received_at DESC LIMIT $${idx} OFFSET $${idx + 1}`,
        [...params, limit, offset],
      );
      missives = (await openRows("missives", dataRes.rows)).map(rowToMissive);
    }

    // Resolve threads
    // One query for the page's threads: one each took ~50 ms apiece, 2-3 s a page.
    const threadIds = [...new Set(missives.map((m) => m.threadId))] as string[];
    const threads = await this.getThreads(threadIds);

    return { missives, threads, total };
  }

  /**
   * This user's candidate messages (newest first) with their decrypted search
   * text. Decrypting every message on every search took 12+ seconds for a
   * 3,000-message mailbox, so decrypted text is kept per message and only
   * re-read when the row's updated_at changes.
   */
  private async searchIndex(
    scope: string,
    params: any[],
  ): Promise<{ id: string; entry: SearchEntry; files: number; classification?: string }[]> {
    const { rows } = await this.pg.query(
      `SELECT id, owner_id, updated_at, classification,
              (SELECT COUNT(*) FROM attachments a WHERE a.missive_id = missives.id)::int AS files
         FROM missives ${scope} ORDER BY received_at DESC`,
      params,
    );
    const key = (r: any) => `${r.owner_id}:${r.id}`;
    const stamp = (r: any) => `${new Date(r.updated_at).getTime()}/${r.files ?? 0}`;
    const stale = rows.filter(
      (r: any) => searchCache.get(key(r))?.stamp !== stamp(r),
    );
    const stamps = new Map(rows.map((r: any) => [key(r), stamp(r)]));
    for (let i = 0; i < stale.length; i += 500) {
      const batch = stale.slice(i, i + 500);
      const ids = batch.map((r: any) => r.id);
      const withFiles = batch.filter((r: any) => r.files > 0).map((r: any) => r.id);
      const [res, fileRes] = await Promise.all([
        this.pg.query(
          `SELECT id, owner_id, updated_at, subject, body, sender_name, sender_address, recipients
           FROM missives WHERE id = ANY($1::text[])`,
          [ids],
        ),
        withFiles.length
          ? this.pg.query(
              `SELECT missive_id, owner_id, filename FROM attachments WHERE missive_id = ANY($1::text[])`,
              [withFiles],
            )
          : Promise.resolve({ rows: [] as any[] }),
      ]);
      const files = new Map<string, string[]>();
      for (const f of await openRows("attachments", fileRes.rows)) {
        const k = `${f.owner_id}:${f.missive_id}`;
        files.set(k, [...(files.get(k) ?? []), String(f.filename ?? "")]);
      }
      for (const r of await openRows("missives", res.rows)) {
        if (searchCache.size >= SEARCH_CACHE_MAX) searchCache.clear();
        searchCache.set(key(r), toSearchEntry(r, stamps.get(key(r)) ?? "", files.get(key(r))));
      }
    }
    return rows
      .map((r: any) => ({
        id: r.id as string,
        entry: searchCache.get(key(r))!,
        files: Number(r.files ?? 0),
        classification: (r.classification ?? undefined) as string | undefined,
      }))
      .filter((c) => c.entry);
  }

  /**
   * What a few typed letters find, for the search box's suggestions: the
   * people, subjects, attachment names and categories that contain them,
   * most frequent first.
   */
  async suggest(typed: string): Promise<SearchSuggestions> {
    const q = typed.trim().toLowerCase();
    const empty: SearchSuggestions = { people: [], subjects: [], files: [], categories: [] };
    if (q.length < 2) return empty;
    // Newest first, so each match weighs less the older its message is:
    // someone written to this week beats a sender from two years ago.
    const candidates = await this.searchIndex("WHERE folder <> 'spam' AND status <> 'deleted'", []);
    const weight = (i: number) => 1 / (1 + i / 100);
    type Hit = { score: number; count: number };
    const people = new Map<string, Hit & { name?: string; address: string; from: number; to: number }>();
    const subjects = new Map<string, Hit & { subject: string }>();
    const files = new Map<string, Hit & { name: string }>();
    const categories = new Map<string, Hit & { name: string }>();
    const bump = <T extends Hit>(map: Map<string, T>, key: string, make: () => T, w: number) => {
      const e = map.get(key) ?? make();
      e.score += w;
      e.count++;
      map.set(key, e);
      return e;
    };
    const unprefixed = (s: string) => s.replace(/^((re|fwd?|aw|sv)\s*:\s*)+/i, "").trim();
    candidates.forEach((c, i) => {
      const w = weight(i);
      const person = (who: string, role: "from" | "to") => {
        if (!who.toLowerCase().includes(q)) return;
        const m = /^(.*) <(.*)>$/.exec(who);
        const address = (m?.[2] ?? who).trim().toLowerCase();
        if (!address) return;
        const name = m?.[1]?.trim() || undefined;
        const p = bump(people, address, () => ({ address, name, from: 0, to: 0, score: 0, count: 0 }), w);
        p.name ??= name;
        p[role]++;
      };
      person(c.entry.shownFrom, "from");
      for (const t of c.entry.shownTo) person(t, "to");
      if (c.entry.subject.includes(q)) {
        bump(subjects, unprefixed(c.entry.subject), () => ({ subject: unprefixed(c.entry.shownSubject), score: 0, count: 0 }), w);
      }
      for (const f of c.entry.files) {
        if (f.toLowerCase().includes(q)) bump(files, f.toLowerCase(), () => ({ name: f, score: 0, count: 0 }), w);
      }
      const cat = c.classification?.toLowerCase();
      if (cat?.includes(q)) bump(categories, cat, () => ({ name: cat, score: 0, count: 0 }), w);
    });
    // A word that starts with what's typed ("mai" → "Mai Tran") beats one
    // that only contains it ("Germaine"); then the weighted count.
    const starts = (v: string) => v.toLowerCase().split(/[\s.@_<>()-]+/).some((word) => word.startsWith(q));
    const top = <T extends Hit>(xs: Iterable<T>, text: (x: T) => string, n: number) =>
      [...xs]
        .map((x) => ({ x, s: x.score * (starts(text(x)) ? 4 : 1) }))
        .sort((a, b) => b.s - a.s)
        .slice(0, n)
        .map(({ x }) => {
          const { score: _score, ...rest } = x;
          return rest;
        });
    return {
      people: top(people.values(), (p) => `${p.name ?? ""} ${p.address}`, 3),
      subjects: top(subjects.values(), (s) => s.subject, 3),
      files: top(files.values(), (f) => f.name, 2),
      categories: top(categories.values(), (c) => c.name, 2),
    };
  }

  /**
   * Builds the current user's search index ahead of their first search, so
   * a search right after a restart doesn't decrypt the whole mailbox first.
   */
  async warmSearchIndex(): Promise<void> {
    await this.searchIndex("WHERE folder <> 'spam' AND status <> 'deleted'", []);
  }

  /** Full list rows for these ids, in the given order. */
  private async listByIds(ids: string[]): Promise<Missive[]> {
    if (ids.length === 0) return [];
    const { rows } = await this.pg.query(
      `SELECT ${MISSIVE_LIST_COLUMNS} FROM missives WHERE id = ANY($1::text[])`,
      [ids],
    );
    const byId = new Map(
      (await openRows("missives", rows)).map((r: any) => [r.id, rowToMissive(r)]),
    );
    return ids.map((id) => byId.get(id)).filter((m): m is Missive => !!m);
  }

  /**
   * Messages that best match a question in plain words, for AI search: each
   * message scores one point per term found (sender, recipients, subject or
   * body), most matching terms first, newest first among equals.
   */
  async searchByTerms(terms: string[], limit = 15): Promise<Missive[]> {
    const wanted = [...new Set(terms.map((t) => t.toLowerCase()).filter(Boolean))];
    if (wanted.length === 0) return [];
    const candidates = await this.searchIndex(
      "WHERE folder <> 'spam' AND status <> 'deleted'",
      [],
    );
    const scored = candidates
      .map((c, order) => ({
        id: c.id,
        order,
        score: wanted.reduce((n, t) => n + (c.entry.text.includes(t) ? 1 : 0), 0),
      }))
      .filter((c) => c.score > 0)
      .sort((a, b) => b.score - a.score || a.order - b.order);
    return this.listByIds(scored.slice(0, limit).map((c) => c.id));
  }

  // ── Folders ──

  /** Polled by the open app for its unread counts, so it's memoized until something is written. */
  async listFolders(): Promise<(Folder & { missiveCount: number })[]> {
    return this.pg.memo("folders", async () => {
      const { rows } = await this.pg.query(
        // The sidebar shows how many are unread in each folder.
        `SELECT f.*, COUNT(m.id) FILTER (WHERE m.status = 'unread')::int AS missive_count
         FROM folders f
         LEFT JOIN missives m ON m.folder = f.slug
         GROUP BY f.owner_id, f.id
         ORDER BY f.ord ASC`,
      );
      return rows.map(rowToFolder);
    });
  }

  async createFolder(data: {
    name: string;
    slug: string;
    icon?: string;
    color?: string;
  }): Promise<Folder> {
    const { rows } = await this.pg.query(
      `INSERT INTO folders (id, name, slug, icon, color, system, ord, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,false,(SELECT COALESCE(MAX(ord), 6) + 1 FROM folders),NOW(),NOW())
       RETURNING *`,
      [data.slug, data.name, data.slug, data.icon ?? null, data.color ?? null],
    );
    return rowToFolder(rows[0]);
  }

  /**
   * Marks a thread's messages read or unread; returns those that changed, with
   * what's needed to mirror it to Gmail. Your own sent mail is always read.
   */
  async setThreadRead(
    threadId: string,
    read: boolean,
  ): Promise<
    {
      id: string;
      provider: string;
      provider_message_id: string;
      account_email: string | null;
    }[]
  > {
    const { rows } = await this.pg.query(
      `UPDATE missives SET status = $2, updated_at = NOW()
        WHERE thread_id = $1 AND direction = 'inbound' AND status = $3
        RETURNING id, provider, provider_message_id, account_email, owner_id`,
      [threadId, read ? "read" : "unread", read ? "unread" : "read"],
    );
    return openRows("missives", rows);
  }

  /** Marks everything unread in a folder as read; returns those that changed. */
  async markFolderRead(folder: string): Promise<
    {
      id: string;
      provider: string;
      provider_message_id: string;
      account_email: string | null;
    }[]
  > {
    const { rows } = await this.pg.query(
      `UPDATE missives SET status = 'read', updated_at = NOW()
        WHERE folder = $1 AND status = 'unread'
        RETURNING id, provider, provider_message_id, account_email, owner_id`,
      [folder],
    );
    return openRows("missives", rows);
  }

  async moveMissive(id: string, folder: string): Promise<void> {
    await this.pg.query(
      "UPDATE missives SET folder = $1, filed_by_user_at = NOW(), updated_at = NOW() WHERE id = $2",
      [folder, id],
    );
  }

  async classifyMissive(id: string, classification: string): Promise<void> {
    const folder = classificationToFolder(classification);
    if (folder) {
      await this.pg.query(
        "UPDATE missives SET classification = $1, folder = $2, filed_by_user_at = NOW(), updated_at = NOW() WHERE id = $3",
        [classification, folder, id],
      );
    } else {
      await this.pg.query(
        "UPDATE missives SET classification = $1, filed_by_user_at = NOW(), updated_at = NOW() WHERE id = $2",
        [classification, id],
      );
    }
  }

  async classifyThread(
    threadId: string,
    classification: string,
  ): Promise<void> {
    const folder = classificationToFolder(classification);
    if (folder) {
      await this.pg.query(
        "UPDATE missives SET classification = $1, folder = $2, filed_by_user_at = NOW(), updated_at = NOW() WHERE thread_id = $3",
        [classification, folder, threadId],
      );
    } else {
      await this.pg.query(
        "UPDATE missives SET classification = $1, filed_by_user_at = NOW(), updated_at = NOW() WHERE thread_id = $2",
        [classification, threadId],
      );
    }
  }

  async moveThread(threadId: string, folder: string): Promise<void> {
    await this.pg.query(
      "UPDATE missives SET folder = $1, filed_by_user_at = NOW(), updated_at = NOW() WHERE thread_id = $2",
      [folder, threadId],
    );
  }

  /** Find other missives with the same sender domain currently in `folder`. */
  async findMissivesBySenderDomain(
    domain: string,
    folder: string,
    excludeId: string,
    limit = 20,
  ): Promise<{ id: string }[]> {
    // sender_address is encrypted: narrow by folder in SQL, match the domain here.
    const { rows } = await this.pg.query(
      `SELECT id, owner_id, sender_address FROM missives WHERE folder = $1 AND id <> $2 ORDER BY received_at DESC`,
      [folder, excludeId],
    );
    const suffix = `@${domain.toLowerCase()}`;
    return (await openRows("missives", rows))
      .filter((r) =>
        String(r.sender_address ?? "")
          .toLowerCase()
          .endsWith(suffix),
      )
      .slice(0, limit)
      .map((r) => ({ id: r.id }));
  }

  /** Messages in a folder from exactly this sender (sender_address is encrypted, so matched here). */
  async findMissivesBySender(
    address: string,
    folder: string,
    excludeId: string,
    limit = 50,
  ): Promise<{ id: string }[]> {
    const { rows } = await this.pg.query(
      `SELECT id, owner_id, sender_address FROM missives WHERE folder = $1 AND id <> $2 ORDER BY received_at DESC`,
      [folder, excludeId],
    );
    const wanted = address.trim().toLowerCase();
    return (await openRows("missives", rows))
      .filter(
        (r) =>
          String(r.sender_address ?? "")
            .trim()
            .toLowerCase() === wanted,
      )
      .slice(0, limit)
      .map((r) => ({ id: r.id }));
  }

  /** Files messages as spam (folder and classification), or takes them back to the inbox. */
  async setSpam(ids: string[], spam: boolean): Promise<void> {
    if (!ids.length) return;
    await this.pg.query(
      spam
        ? `UPDATE missives SET folder = 'spam', classification = 'spam', filed_by_user_at = NOW(), updated_at = NOW() WHERE id = ANY($1::text[])`
        : `UPDATE missives SET folder = 'inbox', classification = CASE WHEN classification = 'spam' THEN 'other' ELSE classification END, filed_by_user_at = NOW(), updated_at = NOW() WHERE id = ANY($1::text[])`,
      [ids],
    );
  }

  /** Move multiple missives to a folder in one query. */
  async batchMoveMissives(ids: string[], folder: string): Promise<void> {
    await this.pg.query(
      `UPDATE missives SET folder = $1, filed_by_user_at = NOW(), updated_at = NOW() WHERE id = ANY($2::text[])`,
      [folder, ids],
    );
  }

  // ── Organizations ──

  async setMissiveOrganizations(
    id: string,
    organizations: string[],
  ): Promise<void> {
    await this.pg.query(
      "UPDATE missives SET organizations = $1, updated_at = NOW() WHERE id = $2",
      [organizations, id],
    );
  }

  async setThreadOrganizations(
    threadId: string,
    organizations: string[],
  ): Promise<void> {
    await this.pg.query(
      "UPDATE missives SET organizations = $1, updated_at = NOW() WHERE thread_id = $2",
      [organizations, threadId],
    );
  }

  /** List all distinct organizations across all missives. */
  async listOrganizations(): Promise<string[]> {
    const { rows } = await this.pg.query(
      "SELECT DISTINCT unnest(organizations) AS org FROM missives WHERE organizations != '{}' ORDER BY org",
    );
    return rows.map((r: any) => r.org);
  }

  // ── Projects ──

  async setMissiveProjects(id: string, projects: string[]): Promise<void> {
    await this.pg.query(
      "UPDATE missives SET projects = $1, updated_at = NOW() WHERE id = $2",
      [projects, id],
    );
  }

  async setThreadProjects(threadId: string, projects: string[]): Promise<void> {
    await this.pg.query(
      "UPDATE missives SET projects = $1, updated_at = NOW() WHERE thread_id = $2",
      [projects, threadId],
    );
  }

  /** List all distinct projects across all missives. */
  async listProjects(): Promise<string[]> {
    const { rows } = await this.pg.query(
      "SELECT DISTINCT unnest(projects) AS proj FROM missives WHERE projects != '{}' ORDER BY proj",
    );
    return rows.map((r: any) => r.proj);
  }
}

/** Stored Reply-To: JSON text of addresses (null when the message had none). */
function parseAddresses(value: unknown): Missive["replyTo"] {
  if (typeof value !== "string" || !value) return undefined;
  try {
    const list = JSON.parse(value);
    return Array.isArray(list) && list.length ? list : undefined;
  } catch {
    return undefined;
  }
}

function rowToMissive(row: any): Missive {
  return {
    id: row.id,
    threadId: row.thread_id,
    channel: row.channel,
    direction: row.direction,
    provider: row.provider,
    providerMessageId: row.provider_message_id,
    subject: row.subject ?? undefined,
    body: row.body,
    bodyHtml: row.body_html ?? undefined,
    from: { name: row.sender_name ?? undefined, address: row.sender_address },
    to:
      typeof row.recipients === "string"
        ? JSON.parse(row.recipients)
        : row.recipients,
    replyTo: parseAddresses(row.reply_to),
    cc: parseAddresses(row.cc_list),
    bcc: parseAddresses(row.bcc_list),
    status: row.status,
    classification: row.classification ?? undefined,
    folder: row.folder ?? "inbox",
    accountEmail: row.account_email ?? undefined,
    organizations: row.organizations ?? undefined,
    projects: row.projects ?? undefined,
    receivedAt: row.received_at.toISOString(),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function rowToThread(row: any): Thread {
  return {
    id: row.id,
    provider: row.provider,
    providerThreadId: row.provider_thread_id,
    subject: row.subject ?? undefined,
    participants:
      typeof row.participants === "string"
        ? JSON.parse(row.participants)
        : row.participants,
    messageCount: row.message_count,
    missiveIds: row.missive_ids ?? [],
    lastActivityAt: row.last_activity_at.toISOString(),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function rowToFolder(row: any): Folder & { missiveCount: number } {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    icon: row.icon ?? undefined,
    color: row.color ?? undefined,
    system: row.system,
    order: row.ord,
    missiveCount: row.missive_count ?? 0,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function classificationToFolder(classification: string): string | null {
  const map: Record<string, string> = {
    invoice: "invoices",
    complaint: "complaints",
    lead: "leads",
    support: "support",
    personal: "personal",
    notification: "inbox",
    newsletter: "archived",
    meeting: "archived",
    spam: "spam",
    other: "archived",
  };
  return map[classification?.toLowerCase()] ?? null;
}
