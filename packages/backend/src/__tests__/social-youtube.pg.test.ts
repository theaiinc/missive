import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Logger } from "@nestjs/common";
import { EventEmitter2 } from "@nestjs/event-emitter";
import { Pool } from "pg";
import { PostgresService } from "../storage/postgres.service";
import { StorageService } from "../storage/storage.service";
import { ConnectorStore } from "../connector.store";
import { runAsTeam, runAsUser } from "../request-context";
import { SocialService } from "../social/social.service";
import { SocialStore, socialMissiveId, socialThreadId } from "../social/social-store";
import { SocialOutbox } from "../social/social-outbox";
import { TeamsService } from "../social/teams.service";
import { YouTubeAdapter } from "../social/youtube.adapter";
import { YOUTUBE_SCOPE } from "../social/youtube-api";
import { nextPacificMidnight, pacificDay } from "../social/youtube-quota";
import {
  CHANNEL_ID,
  CHANNELS_MINE,
  INVALID_GRANT,
  REPLIES_2,
  REPLY_1A,
  REPLY_1B,
  THREADS_PAGE_1,
  THREADS_PAGE_2,
  TOP_1,
  TOP_2,
  UNAUTHENTICATED,
  VIDEOS,
  shifted,
} from "./fixtures/youtube";

/**
 * Phase 4 end to end on a real Postgres (TEST_DATABASE_URL, a throwaway
 * database): a channel connected through Google's sign-in, the poller filing
 * its comments (deduplicated, with our own replies matched to who sent them),
 * replies, hold-for-review and reject/delete, the quota meter in
 * social_accounts.state, and a revoked grant asking for a reconnect. Google is
 * faked; nothing leaves the machine.
 */
const url = process.env.TEST_DATABASE_URL;
const adminUrl = process.env.TEST_ADMIN_DATABASE_URL ?? url;

const MEMBER = { id: "e5000000-0000-4000-8000-000000000001", email: "member@example.test" };
const MODERATOR = { id: "e5000000-0000-4000-8000-000000000002", email: "mod@example.test" };
const PEOPLE = [MEMBER, MODERATOR];
const GROUP = "e6000000-0000-4000-8000-000000000001";
const ACCESS = "ya29.access-token-for-yt-pg-tests";
const REFRESH = "1//refresh-token-for-yt-pg-tests";
const SECRET = "test-pg-client-secret-not-real";

type Call = { method: string; path: string; query: URLSearchParams; body: string | undefined; auth: string | undefined; url: string };

function google() {
  const calls: Call[] = [];
  const state = { extraReplies: [] as unknown[], failNextInsert: false, refuseRefresh: false, scope: YOUTUBE_SCOPE };
  let n = 0;
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = u.host === "oauth2.googleapis.com" ? u.pathname.slice(1) : u.pathname.replace(/^\/youtube\/v3\//, "");
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ method, path, query: u.searchParams, body: init?.body ? String(init.body) : undefined, auth: headers.authorization, url: String(input) });
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (path === "token") {
      const form = new URLSearchParams(String(init?.body));
      if (form.get("grant_type") === "authorization_code") return json({ access_token: ACCESS, refresh_token: REFRESH, expires_in: 3599, scope: state.scope, token_type: "Bearer" });
      return state.refuseRefresh ? json(INVALID_GRANT, 400) : json({ access_token: `${ACCESS}-fresh`, expires_in: 3599, scope: YOUTUBE_SCOPE });
    }
    if (path === "revoke") return new Response("", { status: 200 });
    if (method === "GET" && path === "channels") return json(CHANNELS_MINE);
    if (method === "GET" && path === "videos") return json(VIDEOS);
    if (method === "GET" && path === "commentThreads") {
      const page = shifted(u.searchParams.get("pageToken") ? THREADS_PAGE_2 : THREADS_PAGE_1);
      // Replies written since (our own, echoed back by the poll) under thread 1.
      if (!u.searchParams.get("pageToken") && state.extraReplies.length) {
        const first = page.items[0] as any;
        first.replies.comments.push(...state.extraReplies);
        first.snippet.totalReplyCount = first.replies.comments.length;
      }
      return json(page);
    }
    if (method === "GET" && path === "comments") return json(shifted(REPLIES_2));
    if (method === "POST" && path === "comments") {
      if (state.failNextInsert) {
        state.failNextInsert = false;
        return json(UNAUTHENTICATED, 401);
      }
      const body = JSON.parse(String(init?.body));
      return json({ kind: "youtube#comment", id: `${body.snippet.parentId}.sent${++n}`, snippet: { parentId: body.snippet.parentId, textOriginal: body.snippet.textOriginal } });
    }
    if (path === "comments/setModerationStatus" || method === "DELETE") return new Response(null, { status: 204 });
    return json({ error: { code: 404, message: "Not found", errors: [{ reason: "notFound" }] } }, 404);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls, state, of: (method: string, path: string) => calls.filter((c) => c.method === method && c.path === path) };
}

describe.skipIf(!url)("YouTube in a team inbox (Postgres)", () => {
  let pg: PostgresService;
  let admin: Pool;
  let team: string;
  let social: SocialService;
  let store: SocialStore;
  let g: ReturnType<typeof google>;
  const asTeam = <T>(fn: () => Promise<T>) => runAsTeam(team, null, fn);
  const count = (sql: string, params: unknown[] = []) => asTeam(async () => Number((await pg.query(sql, params)).rows[0].n));
  const thread1 = () => socialThreadId(team, "youtube", TOP_1);
  const account = async () => (await runAsUser(MEMBER, () => social.accounts(team))).find((a) => a.platform === "youtube")!;
  const row = async () => (await asTeam(() => store.accounts())).find((a) => a.platform === "youtube")!;

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    process.env.MISSIVE_DATA_KEY ??= "test-key-0123456789abcdef0123456789abcdef";
    process.env.YOUTUBE_CLIENT_ID = "1234-yt.apps.googleusercontent.com";
    process.env.YOUTUBE_CLIENT_SECRET = SECRET;
    process.env.APP_URL = "https://missive.example.com";
    for (const m of ["log", "warn", "error"] as const) vi.spyOn(Logger.prototype, m).mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    pg = new PostgresService();
    await pg.onModuleInit();
    admin = new Pool({ connectionString: adminUrl, max: 2 });

    await cleanUp();
    await admin.query("INSERT INTO domains (name) VALUES ('youtube-test.example') ON CONFLICT DO NOTHING");
    for (const p of PEOPLE) await admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [p.id, `${p.id}@example.test`]);
    await admin.query("INSERT INTO mail_groups (id, address, address_bidx, domain, name) VALUES ($1, 'yt@youtube-test.example', 'youtube-test-bidx', 'youtube-test.example', 'YT')", [GROUP]);
    await admin.query("INSERT INTO mail_group_members (group_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'moderator')", [GROUP, MEMBER.id, MODERATOR.id]);
    team = (await pg.systemQuery("SELECT create_team_inbox($1, 'YT') AS id", [GROUP])).rows[0].id;

    const storage = new StorageService(pg);
    store = new SocialStore(pg, storage);
    social = new SocialService(store, new SocialOutbox(pg), new ConnectorStore(pg), storage, new TeamsService(pg), new EventEmitter2());
    g = google();
    social.register(new YouTubeAdapter(g.fetchImpl));
    social.fetchGoogle = g.fetchImpl;
  });

  async function cleanUp() {
    const { rows: owners } = await admin.query("SELECT id FROM team_inboxes WHERE group_id = $1", [GROUP]);
    const ids = [...owners.map((r) => r.id as string), ...PEOPLE.map((p) => p.id)];
    const { rows: tables } = await admin.query(
      `SELECT c.table_name FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
        WHERE c.table_schema = 'public' AND c.column_name = 'owner_id' AND t.table_type = 'BASE TABLE'`,
    );
    let pending = tables.map((r) => r.table_name as string);
    for (let round = 0; pending.length && round < 5; round++) {
      const held: string[] = [];
      for (const table of pending) await admin.query(`DELETE FROM "${table}" WHERE owner_id = ANY($1::uuid[])`, [ids]).catch(() => held.push(table));
      pending = held;
    }
    await admin.query("DELETE FROM social_accounts WHERE external_id = $1", [CHANNEL_ID]);
    await admin.query("DELETE FROM users WHERE id IN (SELECT id FROM team_inboxes WHERE group_id = $1)", [GROUP]);
    await admin.query("DELETE FROM mail_groups WHERE id = $1", [GROUP]);
    await admin.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [PEOPLE.map((p) => p.id)]);
  }

  afterAll(async () => {
    for (const k of ["YOUTUBE_CLIENT_ID", "YOUTUBE_CLIENT_SECRET"]) delete process.env[k];
    vi.restoreAllMocks();
    if (admin) await cleanUp().catch(() => undefined);
    await pg?.pool.end();
    await admin?.end();
  });

  it("only owners and moderators start a Google sign-in, and a stranger's callback is refused", async () => {
    await expect(runAsUser(MEMBER, () => social.youtubeAuthorize(team))).rejects.toMatchObject({ status: 403 });
    const { url: consent } = await runAsUser(MODERATOR, () => social.youtubeAuthorize(team));
    const state = new URL(consent).searchParams.get("state")!;
    expect(await runAsUser(MEMBER, () => social.youtubeCallback("code-x", state))).toContain("social_error=");
    expect(g.of("POST", "token")).toHaveLength(0);
  });

  it("refuses a sign-in where the person unticked the YouTube permission", async () => {
    const { url: consent } = await runAsUser(MODERATOR, () => social.youtubeAuthorize(team));
    g.state.scope = "openid";
    const back = await runAsUser(MODERATOR, () => social.youtubeCallback("code-1", new URL(consent).searchParams.get("state")!));
    g.state.scope = YOUTUBE_SCOPE;
    expect(decodeURIComponent(back)).toMatch(/needs permission to manage your YouTube comments/);
  });

  it("connects a channel: trades the code, lists the channel, stores the tokens sealed, backfills", async () => {
    const { url: consent } = await runAsUser(MODERATOR, () => social.youtubeAuthorize(team));
    const state = new URL(consent).searchParams.get("state")!;
    const back = await runAsUser(MODERATOR, () => social.youtubeCallback("code-2", state));
    expect(back).toBe(`/settings?youtube_pick=${encodeURIComponent(state)}#social-accounts`);
    const exchange = g.of("POST", "token").at(-1)!;
    expect(Object.fromEntries(new URLSearchParams(exchange.body))).toMatchObject({
      grant_type: "authorization_code",
      code: "code-2",
      redirect_uri: "https://missive.example.com/api/v1/social/youtube/callback",
    });
    const channels = g.of("GET", "channels").at(-1)!;
    expect(channels.query.get("mine")).toBe("true");
    expect(channels.auth).toBe(`Bearer ${ACCESS}`);

    expect(await runAsUser(MODERATOR, () => social.pendingChannels(state))).toEqual({ teamId: team, channels: [{ id: CHANNEL_ID, name: "Bugmole" }] });
    // Pending sign-ins belong to whoever started them.
    expect(() => runAsUser(MEMBER, () => social.pendingChannels(state))).toThrow(/expired/);
    const connected = await runAsUser(MODERATOR, () => social.connectChannels(state, [CHANNEL_ID]));
    expect(connected).toMatchObject([{ platform: "youtube", externalId: CHANNEL_ID, displayName: "Bugmole", status: "active" }]);
    await vi.waitFor(async () => expect((await account()).backfilledAt).not.toBeNull());

    // The tokens are in the connector, sealed: neither appears in the database in the clear.
    const { rows } = await admin.query("SELECT credentials::text AS c FROM connectors WHERE provider = 'youtube'");
    expect(rows).toHaveLength(1);
    expect(rows[0].c).not.toContain(ACCESS);
    expect(rows[0].c).not.toContain(REFRESH);
    for (const c of g.calls) {
      expect(c.url).not.toContain(ACCESS);
      expect(c.url).not.toContain(REFRESH);
    }
  });

  it("files the backfill into threads per top-level comment under each video, with our own reply outbound", async () => {
    const detail = await runAsUser(MEMBER, () => social.thread(team, thread1()));
    expect(detail.thread).toMatchObject({ platform: "youtube", kind: "comment", postUrl: expect.stringMatching(/^https:\/\/www\.youtube\.com\/watch\?v=/), postExcerpt: "The green one: first look" });
    expect(detail.actions).toEqual(["reply", "comment", "hide", "delete"]);
    expect(detail.messages.map((m) => [m.providerMessageId, m.direction])).toEqual(
      expect.arrayContaining([
        [TOP_1, "inbound"],
        [REPLY_1A.id, "inbound"],
        [REPLY_1B.id, "outbound"],
      ]),
    );
    // Thread 2's replies beyond the ones commentThreads carried came from comments.list.
    expect(await count("SELECT count(*) AS n FROM missives WHERE thread_id = $1", [socialThreadId(team, "youtube", TOP_2)])).toBe(4);
  });

  it("shows today's quota in the accounts API", async () => {
    const a = await account();
    expect(a.state).toMatchObject({ quotaDay: pacificDay(Date.now()), quotaLimit: 10_000, quotaBlockedUntil: null });
    // channels.list during sign-in isn't metered (no account yet); the backfill's reads are.
    expect(a.state.quotaUsed).toBeGreaterThanOrEqual(3);
    expect(a.state.quotaUsed).toBeLessThan(20);
  });

  it("dedupes: polling again files nothing twice", async () => {
    const before = await count("SELECT count(*) AS n FROM missives WHERE provider = 'youtube'");
    await asTeam(async () => social.reconcile(await row(), true));
    expect(await count("SELECT count(*) AS n FROM missives WHERE provider = 'youtube'")).toBe(before);
  });

  it("replies as the channel (50 units), and keeps who sent it when the poll brings the reply back", async () => {
    const used = (await account()).state.quotaUsed as number;
    const sent = await runAsUser(MEMBER, () => social.act(team, thread1(), { kind: "reply", text: "Ships Monday!", clientKey: "yt-reply-0001" }));
    expect(sent).toMatchObject({ state: "sent", createdBy: MEMBER.id });
    expect(JSON.parse(g.of("POST", "comments").at(-1)!.body!)).toEqual({ snippet: { parentId: TOP_1, textOriginal: "Ships Monday!" } });
    expect((await account()).state.quotaUsed).toBe(used + 50);
    // The poll reads it back, written by the channel.
    g.state.extraReplies.push({ id: sent.platformId, snippet: { parentId: TOP_1, videoId: "dQw4w9WgXc1", authorDisplayName: "@bugmole", authorChannelId: { value: CHANNEL_ID }, textOriginal: "Ships Monday!", publishedAt: new Date().toISOString() } });
    await asTeam(async () => social.reconcile(await row()));
    const detail = await runAsUser(MEMBER, () => social.thread(team, thread1()));
    expect(detail.messages.filter((m) => m.providerMessageId === sent.platformId)).toMatchObject([{ direction: "outbound", sentBy: MEMBER.id, body: "Ships Monday!" }]);
    await expect(runAsUser(MEMBER, () => social.act(team, thread1(), { kind: "reply", imageUrl: "https://cdn.example.com/a.jpg" }))).rejects.toThrow(/text only/);
    await expect(runAsUser(MEMBER, () => social.act(team, thread1(), { kind: "like", messageId: TOP_1 }))).rejects.toThrow(/can't do that/);
  });

  it("only moderators hide (hold for review) and remove: others' comments are rejected, our own deleted", async () => {
    await expect(runAsUser(MEMBER, () => social.act(team, thread1(), { kind: "hide", messageId: REPLY_1A.id, hidden: true }))).rejects.toMatchObject({ status: 403 });
    expect((await runAsUser(MODERATOR, () => social.act(team, thread1(), { kind: "hide", messageId: REPLY_1A.id, hidden: true }))).state).toBe("sent");
    expect(g.calls.at(-1)).toMatchObject({ method: "POST", path: "comments/setModerationStatus" });
    expect(Object.fromEntries(g.calls.at(-1)!.query)).toEqual({ id: REPLY_1A.id, moderationStatus: "heldForReview" });
    expect((await runAsUser(MODERATOR, () => social.act(team, thread1(), { kind: "delete", messageId: REPLY_1A.id }))).state).toBe("sent");
    expect(Object.fromEntries(g.calls.at(-1)!.query)).toEqual({ id: REPLY_1A.id, moderationStatus: "rejected" });
    expect((await runAsUser(MODERATOR, () => social.act(team, thread1(), { kind: "delete", messageId: REPLY_1B.id }))).state).toBe("sent");
    expect(g.calls.at(-1)).toMatchObject({ method: "DELETE", path: "comments" });
    expect(g.calls.at(-1)!.query.get("id")).toBe(REPLY_1B.id);
    const detail = await runAsUser(MEMBER, () => social.thread(team, thread1()));
    expect(detail.messages.find((m) => m.providerMessageId === REPLY_1A.id)).toMatchObject({ hidden: true, status: "deleted" });
    expect(detail.messages.find((m) => m.providerMessageId === REPLY_1B.id)).toMatchObject({ status: "deleted" });
  });

  it("keeps the meter right when the poller and the outbox charge at once", async () => {
    const before = ((await row()).state.quotaUsed as number) ?? 0;
    const today = pacificDay(Date.now());
    const id = (await row()).id;
    await asTeam(() =>
      Promise.all(
        Array.from({ length: 6 }, () =>
          store.updateState(id, (s) => ({ quotaDay: today, quotaUsed: (s.quotaDay === today ? Number(s.quotaUsed ?? 0) : 0) + 1 })),
        ),
      ),
    );
    expect((await row()).state.quotaUsed).toBe(before + 6);
  });

  it("near the limit: polling stops and a reply waits for Pacific midnight instead of going over", async () => {
    const id = (await row()).id;
    const today = pacificDay(Date.now());
    await admin.query("UPDATE social_accounts SET state = state || $2::jsonb WHERE id = $1", [id, JSON.stringify({ quotaDay: today, quotaUsed: 9_990, quotaLimit: 10_000 })]);
    const calls = g.calls.length;
    expect(await asTeam(async () => social.reconcile(await row()))).toBe(0);
    const queued = await runAsUser(MEMBER, () => social.act(team, thread1(), { kind: "reply", text: "Tomorrow!", clientKey: "yt-reply-0002" }));
    expect(queued).toMatchObject({ state: "pending", errorCode: "quota" });
    expect(Date.parse(queued.nextAttemptAt)).toBe(nextPacificMidnight(Date.now()));
    expect(g.calls.length).toBe(calls);
    expect((await account()).state).toMatchObject({ quotaUsed: 9_990 });
    await admin.query("UPDATE social_accounts SET state = state || $2::jsonb WHERE id = $1", [id, JSON.stringify({ quotaUsed: 0 })]);
  });

  it("a revoked grant (invalid_grant) blocks the send and asks the team to reconnect", async () => {
    g.state.failNextInsert = true;
    g.state.refuseRefresh = true;
    const blocked = await runAsUser(MEMBER, () => social.act(team, thread1(), { kind: "reply", text: "Hello?", clientKey: "yt-reply-0003" }));
    expect(blocked).toMatchObject({ state: "blocked", errorCode: "invalid_grant" });
    expect(await account()).toMatchObject({ status: "needs_reauth" });
    g.state.refuseRefresh = false;
  });

  it("disconnecting revokes the Google grant and removes the stored tokens", async () => {
    const a = await account();
    await runAsUser(MODERATOR, () => social.disconnect(team, a.id));
    const revoke = g.of("POST", "revoke").at(-1)!;
    expect(revoke.url).toBe("https://oauth2.googleapis.com/revoke");
    expect(new URLSearchParams(revoke.body).get("token")).toBe(REFRESH);
    expect((await runAsUser(MEMBER, () => social.accounts(team))).filter((x) => x.platform === "youtube")).toHaveLength(0);
    expect((await admin.query("SELECT count(*) AS n FROM connectors WHERE provider = 'youtube'")).rows[0].n).toBe("0");
    // The conversations stay.
    expect(await count("SELECT count(*) AS n FROM missives WHERE id = $1", [await asTeam(async () => socialMissiveId(team, "youtube", TOP_1))])).toBe(1);
  });
});
