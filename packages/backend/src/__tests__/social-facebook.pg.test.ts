import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Logger } from "@nestjs/common";
import { EventEmitter2 } from "@nestjs/event-emitter";
import { Pool } from "pg";
import { PostgresService } from "../storage/postgres.service";
import { StorageService } from "../storage/storage.service";
import { ConnectorStore } from "../connector.store";
import { runAsTeam, runAsUser } from "../request-context";
import { SocialEventsService } from "../social/social-events";
import { SocialService } from "../social/social.service";
import { SocialStore, socialMissiveId } from "../social/social-store";
import { SocialOutbox } from "../social/social-outbox";
import { TeamsService } from "../social/teams.service";
import { FacebookAdapter } from "../social/facebook.adapter";
import { GRAPH_COMMENTS, GRAPH_POST, PAGE_ID, PAGE_REPLY_ECHO, POST_ID, REPLY_COMMENT, TOP_LEVEL_COMMENT, webhookBody } from "./fixtures/meta-feed";

/**
 * Phase 1 end to end on a real Postgres (TEST_DATABASE_URL, a throwaway
 * database): Facebook comment webhooks filed into a team inbox, deduplicated
 * against redeliveries, reconciliation and our own echoes; replies and
 * moderation through the outbox with the Graph API faked; team roles; content
 * sealed for the team.
 */
const url = process.env.TEST_DATABASE_URL;
const adminUrl = process.env.TEST_ADMIN_DATABASE_URL ?? url;

const MEMBER = { id: "d1000000-0000-4000-8000-000000000001", email: "member@example.test" };
const MODERATOR = { id: "d1000000-0000-4000-8000-000000000002", email: "mod@example.test" };
const OUTSIDER = { id: "d1000000-0000-4000-8000-000000000003", email: "out@example.test" };
const PEOPLE = [MEMBER, MODERATOR, OUTSIDER];
const GROUP = "d2000000-0000-4000-8000-000000000001";
const TOKEN = "EAAB-page-token-for-tests";

/** A fake Graph API: records calls, answers by "METHOD path". */
function graph() {
  const calls: { method: string; path: string; body: any }[] = [];
  let nextId = 9100;
  const failNext: { code?: number }[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    const path = u.pathname.replace(/^\/v\d+\.\d+\//, "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    const fail = failNext.shift();
    if (fail) return new Response(JSON.stringify({ error: { message: "Error validating access token", code: fail.code } }), { status: 400 });
    let json: unknown = { success: true };
    if (method === "GET" && path === POST_ID) json = GRAPH_POST;
    else if (method === "GET" && path === `${PAGE_ID}/published_posts`) json = { data: [GRAPH_POST] };
    else if (method === "GET" && path === `${POST_ID}/comments`) json = GRAPH_COMMENTS;
    else if (method === "POST" && path.endsWith("/comments")) json = { id: `771234567890123_${nextId++}` };
    return new Response(JSON.stringify(json), { status: 200 });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls, failNext };
}

describe.skipIf(!url)("Facebook comments in a team inbox (Postgres)", () => {
  let pg: PostgresService;
  let admin: Pool;
  let team: string;
  let social: SocialService;
  let events: SocialEventsService;
  let emitter: EventEmitter2;
  let api: ReturnType<typeof graph>;
  let threadId: string;

  const asTeam = <T>(fn: () => Promise<T>) => runAsTeam(team, null, fn);
  const count = (sql: string, params: unknown[] = []) => asTeam(async () => Number((await pg.query(sql, params)).rows[0].n));

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    process.env.MISSIVE_DATA_KEY ??= "test-key-0123456789abcdef0123456789abcdef";
    for (const m of ["log", "warn", "error"] as const) vi.spyOn(Logger.prototype, m).mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    pg = new PostgresService();
    await pg.onModuleInit();
    admin = new Pool({ connectionString: adminUrl, max: 2 });

    await cleanUp();
    await admin.query("INSERT INTO domains (name) VALUES ('social-test.example') ON CONFLICT DO NOTHING");
    for (const p of PEOPLE) await admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [p.id, `${p.id}@example.test`]);
    await admin.query("INSERT INTO mail_groups (id, address, address_bidx, domain, name) VALUES ($1, 'social@social-test.example', 'social-test-bidx', 'social-test.example', 'Social')", [GROUP]);
    await admin.query("INSERT INTO mail_group_members (group_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'moderator')", [GROUP, MEMBER.id, MODERATOR.id]);
    team = (await pg.systemQuery("SELECT create_team_inbox($1, 'Social') AS id", [GROUP])).rows[0].id;

    const storage = new StorageService(pg);
    const store = new SocialStore(pg, storage);
    const connectors = new ConnectorStore(pg);
    emitter = new EventEmitter2();
    vi.spyOn(emitter, "emit");
    social = new SocialService(store, new SocialOutbox(pg), connectors, storage, new TeamsService(pg), emitter);
    api = graph();
    social.register(new FacebookAdapter(api.fetchImpl));
    events = new SocialEventsService(pg, store, social);

    // A connected Page (what connectPages does after Facebook Login, minus the Graph calls).
    await asTeam(async () => {
      const connector = await connectors.save("facebook", { provider: "facebook", label: "Bugmole", email: PAGE_ID, tokens: { pageId: PAGE_ID, pageAccessToken: TOKEN }, connectedAt: new Date().toISOString() });
      await store.upsertAccount({ platform: "facebook", externalId: PAGE_ID, displayName: "Bugmole", connectorId: connector.id, subscribedAt: new Date() });
    });
  });

  /** Removes what an earlier run left: every row the test team or people own, then them. */
  async function cleanUp() {
    const { rows: owners } = await admin.query("SELECT id FROM team_inboxes WHERE group_id = $1", [GROUP]);
    const ids = [...owners.map((r) => r.id as string), ...PEOPLE.map((p) => p.id)];
    const { rows: tables } = await admin.query(
      `SELECT c.table_name FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
        WHERE c.table_schema = 'public' AND c.column_name = 'owner_id' AND t.table_type = 'BASE TABLE'`,
    );
    // Children first: retry the tables a foreign key held back until nothing is left to remove.
    let pending = tables.map((r) => r.table_name as string);
    for (let round = 0; pending.length && round < 5; round++) {
      const held: string[] = [];
      for (const table of pending) await admin.query(`DELETE FROM "${table}" WHERE owner_id = ANY($1::uuid[])`, [ids]).catch(() => held.push(table));
      pending = held;
    }
    await admin.query("DELETE FROM social_accounts WHERE external_id = $1", [PAGE_ID]);
    await admin.query("DELETE FROM users WHERE id IN (SELECT id FROM team_inboxes WHERE group_id = $1)", [GROUP]);
    await admin.query("DELETE FROM mail_groups WHERE id = $1", [GROUP]);
    await admin.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [PEOPLE.map((p) => p.id)]);
  }

  afterAll(async () => {
    vi.restoreAllMocks();
    if (admin) await cleanUp().catch(() => undefined);
    await pg?.pool.end();
    await admin?.end();
  });

  it("files a comment and its reply as one thread, and tells the team", async () => {
    const result = await events.handleMeta(webhookBody(TOP_LEVEL_COMMENT, REPLY_COMMENT), "evt-1");
    expect(result).toMatchObject({ routed: 1, duplicates: 0 });
    expect(await count("SELECT count(*) AS n FROM social_threads")).toBe(1);
    expect(await count("SELECT count(*) AS n FROM missives WHERE provider = 'facebook'")).toBe(2);
    const received = vi.mocked(emitter.emit).mock.calls.filter(([e]) => e === "social.received");
    expect(received).toHaveLength(2);
    threadId = (received[0]![1] as { missive: { threadId: string } }).missive.threadId;
    // The post's first line was fetched once for the thread header.
    expect(api.calls.filter((c) => c.path === POST_ID)).toHaveLength(1);
  });

  it("stores the comment sealed for the team, readable by members only", async () => {
    const id = await asTeam(async () => socialMissiveId(team, "facebook", "771234567890123_9001"));
    const { rows } = await admin.query("SELECT body FROM missives WHERE id = $1", [id]);
    expect(rows[0].body).toMatch(/^mv1\./);
    const inbox = await runAsUser(MEMBER, () => social.inbox(team));
    const [account] = inbox.accounts;
    expect(account).toMatchObject({ name: "Bugmole", platform: "facebook" });
    expect(account!.posts[0]).toMatchObject({ postId: POST_ID, postExcerpt: "New drop: the Bugmole field kit." });
    expect(account!.posts[0]!.threads[0]).toMatchObject({ id: threadId, author: "Linh Nguyen", unread: 2, lastMessage: { text: "Asking the same!" } });
    await expect(runAsUser(OUTSIDER, () => social.inbox(team))).rejects.toThrow(/No such team inbox/);
  });

  it("ignores a redelivered webhook and comments the reconciliation finds again", async () => {
    expect(await events.handleMeta(webhookBody(TOP_LEVEL_COMMENT, REPLY_COMMENT), "evt-2")).toMatchObject({ routed: 0, duplicates: 1 });
    const account = await asTeam(async () => (await new SocialStore(pg, new StorageService(pg)).accounts())[0]!);
    await asTeam(() => social.reconcile(account));
    expect(await count("SELECT count(*) AS n FROM missives WHERE provider = 'facebook'")).toBe(2);
    expect(await count("SELECT count(*) AS n FROM social_threads")).toBe(1);
  });

  it("replies as the Page once per compose, records who sent it, and matches the echo", async () => {
    const reply = () => runAsUser(MEMBER, () => social.act(team, threadId, { kind: "reply", text: "Yes, we ship everywhere in Vietnam.", clientKey: "compose-0001" }));
    const sent = await reply();
    expect(sent).toMatchObject({ state: "sent", platformId: "771234567890123_9100", createdBy: MEMBER.id });
    // A double click: same key, nothing new is posted.
    await reply();
    expect(api.calls.filter((c) => c.method === "POST" && c.path === "771234567890123_9001/comments")).toHaveLength(1);

    // Its echo (a feed event by the Page) lands on the same message, keeping who sent it.
    const echo = { ...PAGE_REPLY_ECHO, value: { ...PAGE_REPLY_ECHO.value, comment_id: "771234567890123_9100" } };
    await events.handleMeta(webhookBody(echo), "evt-3");
    expect(await count("SELECT count(*) AS n FROM missives WHERE provider = 'facebook'")).toBe(3);
    const detail = await runAsUser(MEMBER, () => social.thread(team, threadId));
    const mine = detail.messages.find((m) => m.providerMessageId === "771234567890123_9100");
    expect(mine).toMatchObject({ direction: "outbound", sentBy: MEMBER.id, body: "Yes, we ship everywhere in Vietnam." });
    expect(vi.mocked(emitter.emit).mock.calls.filter(([e]) => e === "social.received")).toHaveLength(2);
  });

  it("lets only owners and moderators hide or delete", async () => {
    await expect(runAsUser(MEMBER, () => social.act(team, threadId, { kind: "hide", messageId: "771234567890123_9002" }))).rejects.toThrow(/owners and moderators/);
    const hidden = await runAsUser(MODERATOR, () => social.act(team, threadId, { kind: "hide", messageId: "771234567890123_9002" }));
    expect(hidden.state).toBe("sent");
    expect(api.calls.at(-1)).toMatchObject({ method: "POST", path: "771234567890123_9002", body: { is_hidden: true } });
    const detail = await runAsUser(MEMBER, () => social.thread(team, threadId));
    expect(detail.messages.find((m) => m.providerMessageId === "771234567890123_9002")?.hidden).toBe(true);
    // Not a message of this thread: refused before anything is sent.
    await expect(runAsUser(MODERATOR, () => social.act(team, threadId, { kind: "delete", messageId: "999_1" }))).rejects.toThrow(/No such message/);
  });

  it("assigns, notes and closes threads for the team", async () => {
    await runAsUser(MEMBER, () => social.assign(team, threadId, MODERATOR.id));
    await runAsUser(MODERATOR, () => social.addNote(team, threadId, "Shipping question; answered."));
    await runAsUser(MODERATOR, () => social.setStatus(team, threadId, "done"));
    const detail = await runAsUser(MEMBER, () => social.thread(team, threadId));
    expect(detail.assignment).toMatchObject({ assigneeId: MODERATOR.id, assignedBy: MEMBER.id });
    expect(detail.notes).toMatchObject([{ authorId: MODERATOR.id, body: "Shipping question; answered." }]);
    const { rows } = await admin.query("SELECT body_sealed FROM thread_notes WHERE thread_id = $1", [threadId]);
    expect(rows[0].body_sealed).toMatch(/^mv1\./);
    expect((await runAsUser(MEMBER, () => social.inbox(team))).accounts[0]!.posts).toEqual([]);
    await expect(runAsUser(MEMBER, () => social.assign(team, threadId, OUTSIDER.id))).rejects.toThrow(/aren't in this team/);
  });

  it("reopens a closed thread when someone writes again", async () => {
    const newer = { ...REPLY_COMMENT, value: { ...REPLY_COMMENT.value, comment_id: "771234567890123_9050", created_time: 1_796_460_000 } };
    await events.handleMeta(webhookBody(newer), "evt-4");
    const thread = (await runAsUser(MEMBER, () => social.thread(team, threadId))).thread;
    expect(thread.status).toBe("open");
  });

  it("blocks sends and flags the Page when Facebook refuses its token", async () => {
    api.failNext.push({ code: 190 });
    const row = await runAsUser(MEMBER, () => social.act(team, threadId, { kind: "reply", text: "Hello again", clientKey: "compose-0002" }));
    expect(row).toMatchObject({ state: "blocked", errorCode: "190" });
    expect(row.lastError).toMatch(/reconnected/);
    const [account] = await runAsUser(MEMBER, () => social.accounts(team));
    expect(account).toMatchObject({ status: "needs_reauth" });
    expect(vi.mocked(emitter.emit).mock.calls.some(([e]) => e === "social.needs_reauth")).toBe(true);
  });
});
