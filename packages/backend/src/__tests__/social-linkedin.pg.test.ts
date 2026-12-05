import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Logger } from "@nestjs/common";
import { EventEmitter2 } from "@nestjs/event-emitter";
import { Pool } from "pg";
import { PostgresService } from "../storage/postgres.service";
import { StorageService } from "../storage/storage.service";
import { ConnectorStore } from "../connector.store";
import { runAsTeam, runAsUser } from "../request-context";
import { SocialService } from "../social/social.service";
import { SocialEventsService } from "../social/social-events";
import { SocialStore, socialMissiveId, socialThreadId } from "../social/social-store";
import { AUTH_BLOCK_REASON, SocialOutbox } from "../social/social-outbox";
import { TeamsService } from "../social/teams.service";
import { LinkedInAdapter } from "../social/linkedin.adapter";
import { parseCommentUrn } from "../social/linkedin-api";
import {
  ACLS,
  ACTIVITY_1,
  ADMIN,
  C1,
  C3,
  C4_NEW,
  COMMENT_C4,
  COMMENTS,
  NOW,
  notification,
  ORG,
  ORGS,
  OTHER_ORG,
  POST_1,
  POSTS,
  R1A,
  R1B,
  UNAUTHORIZED,
  WEBHOOK,
} from "./fixtures/linkedin";

/**
 * Phase 5 end to end on a real Postgres (TEST_DATABASE_URL, a throwaway
 * database): a LinkedIn company Page connected through LinkedIn's sign-in, its
 * webhook subscription recorded (social_accounts.webhook_expires_at), the
 * poller and the webhook filing comments (deduplicated, our own matched to who
 * sent them), replies and deletes as the organization, a lapsed grant asking
 * for a reconnect, and reconnecting re-queueing every send blocked for auth
 * (whatever the platform's own code). LinkedIn is faked; nothing leaves the machine.
 */
const url = process.env.TEST_DATABASE_URL;
const adminUrl = process.env.TEST_ADMIN_DATABASE_URL ?? url;

const MEMBER = { id: "e7000000-0000-4000-8000-000000000001", email: "member@example.test" };
const MODERATOR = { id: "e7000000-0000-4000-8000-000000000002", email: "mod@example.test" };
const PEOPLE = [MEMBER, MODERATOR];
const GROUP = "e8000000-0000-4000-8000-000000000001";
const ACCESS = "AQV-access-token-for-li-pg-tests";
const REFRESH = "AQX-refresh-token-for-li-pg-tests";
const SECRET = "test-pg-linkedin-secret-not-real";
const DAY = 86_400_000;

type Call = { method: string; path: string; query: string; body: string | undefined; auth: string | undefined; url: string };

/** Fixture times are relative to NOW; the database's are real: move them to today. */
const TIME_KEYS = new Set(["time", "createdAt", "publishedAt", "lastModifiedAt"]);
const shifted = <T>(value: T): T => {
  const delta = Date.now() - NOW;
  return JSON.parse(JSON.stringify(value), (k, v) => (TIME_KEYS.has(k) && typeof v === "number" ? v + delta : v));
};

function linkedin() {
  const calls: Call[] = [];
  const state = { failNextComment: false, refuseRefresh: false, scope: "r_organization_social,w_organization_social,rw_organization_admin", extra: [] as unknown[] };
  const subscriptions = new Map<string, unknown>();
  let n = 0;
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = u.host === "www.linkedin.com" ? u.pathname.split("/").pop()! : decodeURIComponent(u.pathname.replace(/^\/rest\//, ""));
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ method, path, query: u.search.slice(1), body: init?.body ? String(init.body) : undefined, auth: headers.authorization, url: String(input) });
    const json = (body: unknown, status = 200, h: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: h });
    if (path === "accessToken") {
      const form = new URLSearchParams(String(init?.body));
      if (form.get("grant_type") === "authorization_code") return json({ access_token: ACCESS, expires_in: 5_184_000, refresh_token: REFRESH, refresh_token_expires_in: 31_536_000, scope: state.scope });
      return state.refuseRefresh ? json({ error: "invalid_grant" }, 400) : json({ access_token: `${ACCESS}-fresh`, expires_in: 5_184_000 });
    }
    if (path === "organizationAcls") return json(ACLS);
    if (path.startsWith("organizations/")) return json(ORGS[path.split("/")[1]!] ?? {});
    if (path === "posts") return json(shifted(POSTS));
    if (path.startsWith("posts/")) return json(shifted(POSTS.elements.find((p) => p.id === path.slice(6)) ?? {}));
    if (path.startsWith("eventSubscriptions/")) {
      const key = path.slice("eventSubscriptions/".length);
      if (method === "PUT") {
        subscriptions.set(key, { webhook: JSON.parse(String(init?.body)).webhook, expiresAt: String(Date.now() + 300 * DAY) });
        return new Response(null, { status: 201 });
      }
      if (method === "DELETE") return new Response(null, subscriptions.delete(key) ? { status: 204 } : { status: 404 });
      return subscriptions.has(key) ? json(subscriptions.get(key)) : json({ status: 404 }, 404);
    }
    const one = /^socialActions\/(.+)\/comments\/(\d+)$/.exec(path);
    if (method === "GET" && one) return one[2] === "7300000000000000203" ? json(shifted(COMMENT_C4)) : json({ status: 404 }, 404);
    const list = /^socialActions\/(.+)\/comments$/.exec(path);
    if (method === "GET" && list) {
      const page = shifted(COMMENTS[list[1]!] ?? { paging: {}, elements: [] }) as { elements: unknown[] };
      // Our own replies under C1, read back by the poll.
      if (list[1] === C1) page.elements.push(...state.extra);
      return json(page);
    }
    if (method === "POST" && list) {
      if (state.failNextComment) {
        state.failNextComment = false;
        return json(UNAUTHORIZED, 401);
      }
      const body = JSON.parse(String(init?.body));
      const id = `790000000000000${++n}`;
      const activity = parseCommentUrn(body.parentComment)?.parent ?? ACTIVITY_1;
      return json({ id, commentUrn: `urn:li:comment:(${activity},${id})`, actor: body.actor, object: body.object, message: body.message, created: { time: Date.now() } }, 201, { "x-restli-id": id });
    }
    if (method === "DELETE" && /^socialActions\//.test(path)) return new Response(null, { status: 204 });
    return json({ status: 404, message: "Not found" }, 404);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls, state, subscriptions, of: (method: string, prefix: string) => calls.filter((c) => c.method === method && c.path.startsWith(prefix)) };
}

describe.skipIf(!url)("LinkedIn in a team inbox (Postgres)", () => {
  let pg: PostgresService;
  let admin: Pool;
  let team: string;
  let social: SocialService;
  let store: SocialStore;
  let outbox: SocialOutbox;
  let events: SocialEventsService;
  let li: ReturnType<typeof linkedin>;
  const asTeam = <T>(fn: () => Promise<T>) => runAsTeam(team, null, fn);
  const count = (sql: string, params: unknown[] = []) => asTeam(async () => Number((await pg.query(sql, params)).rows[0].n));
  const thread1 = () => socialThreadId(team, "linkedin", C1);
  const account = async () => (await runAsUser(MEMBER, () => social.accounts(team))).find((a) => a.platform === "linkedin")!;
  const row = async () => (await asTeam(() => store.accounts())).find((a) => a.platform === "linkedin")!;

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    process.env.MISSIVE_DATA_KEY ??= "test-key-0123456789abcdef0123456789abcdef";
    process.env.LINKEDIN_CLIENT_ID = "86pgtestclient";
    process.env.LINKEDIN_CLIENT_SECRET = SECRET;
    process.env.LINKEDIN_APP_ID = "212345678";
    process.env.APP_URL = "https://missive.example.com";
    for (const m of ["log", "warn", "error"] as const) vi.spyOn(Logger.prototype, m).mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    pg = new PostgresService();
    await pg.onModuleInit();
    admin = new Pool({ connectionString: adminUrl, max: 2 });

    await cleanUp();
    await admin.query("INSERT INTO domains (name) VALUES ('linkedin-test.example') ON CONFLICT DO NOTHING");
    for (const p of PEOPLE) await admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [p.id, `${p.id}@example.test`]);
    await admin.query("INSERT INTO mail_groups (id, address, address_bidx, domain, name) VALUES ($1, 'li@linkedin-test.example', 'linkedin-test-bidx', 'linkedin-test.example', 'LI')", [GROUP]);
    await admin.query("INSERT INTO mail_group_members (group_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'moderator')", [GROUP, MEMBER.id, MODERATOR.id]);
    team = (await pg.systemQuery("SELECT create_team_inbox($1, 'LI') AS id", [GROUP])).rows[0].id;

    const storage = new StorageService(pg);
    store = new SocialStore(pg, storage);
    outbox = new SocialOutbox(pg);
    social = new SocialService(store, outbox, new ConnectorStore(pg), storage, new TeamsService(pg), new EventEmitter2());
    events = new SocialEventsService(pg, store, social);
    li = linkedin();
    social.register(new LinkedInAdapter(li.fetchImpl));
    social.fetchLinkedIn = li.fetchImpl;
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
    await admin.query("DELETE FROM social_accounts WHERE external_id = ANY($1::text[])", [[ORG, OTHER_ORG]]);
    await admin.query("DELETE FROM users WHERE id IN (SELECT id FROM team_inboxes WHERE group_id = $1)", [GROUP]);
    await admin.query("DELETE FROM mail_groups WHERE id = $1", [GROUP]);
    await admin.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [PEOPLE.map((p) => p.id)]);
  }

  afterAll(async () => {
    for (const k of ["LINKEDIN_CLIENT_ID", "LINKEDIN_CLIENT_SECRET", "LINKEDIN_APP_ID"]) delete process.env[k];
    vi.restoreAllMocks();
    if (admin) await cleanUp().catch(() => undefined);
    await pg?.pool.end();
    await admin?.end();
  });

  it("only owners and moderators start a LinkedIn sign-in, and a stranger's callback is refused", async () => {
    await expect(runAsUser(MEMBER, () => social.linkedinAuthorize(team))).rejects.toMatchObject({ status: 403 });
    const { url: consent } = await runAsUser(MODERATOR, () => social.linkedinAuthorize(team));
    expect(new URL(consent).searchParams.get("scope")).toBe("r_organization_social w_organization_social rw_organization_admin");
    const state = new URL(consent).searchParams.get("state")!;
    expect(await runAsUser(MEMBER, () => social.linkedinCallback("code-x", state))).toContain("social_error=");
    expect(li.of("POST", "accessToken")).toHaveLength(0);
  });

  it("refuses a sign-in that didn't grant commenting as the Page", async () => {
    const { url: consent } = await runAsUser(MODERATOR, () => social.linkedinAuthorize(team));
    li.state.scope = "r_organization_social,rw_organization_admin";
    const back = await runAsUser(MODERATOR, () => social.linkedinCallback("code-1", new URL(consent).searchParams.get("state")!));
    li.state.scope = "r_organization_social,w_organization_social,rw_organization_admin";
    expect(decodeURIComponent(back)).toMatch(/permission to comment as your LinkedIn Page/);
  });

  it("connects a Page: trades the code, lists the organizations, stores the tokens sealed, subscribes the webhook, backfills", async () => {
    const { url: consent } = await runAsUser(MODERATOR, () => social.linkedinAuthorize(team));
    const state = new URL(consent).searchParams.get("state")!;
    const back = await runAsUser(MODERATOR, () => social.linkedinCallback("code-2", state));
    expect(back).toBe(`/settings?linkedin_pick=${encodeURIComponent(state)}#social-accounts`);
    expect(Object.fromEntries(new URLSearchParams(li.of("POST", "accessToken").at(-1)!.body))).toMatchObject({
      grant_type: "authorization_code",
      code: "code-2",
      redirect_uri: "https://missive.example.com/api/v1/social/linkedin/callback",
    });
    expect(await runAsUser(MODERATOR, () => social.pendingOrganizations(state))).toEqual({
      teamId: team,
      organizations: [
        { id: ORG, name: "Bugmole" },
        { id: OTHER_ORG, name: "Bugmole Labs" },
      ],
    });
    expect(() => runAsUser(MEMBER, () => social.pendingOrganizations(state))).toThrow(/expired/);
    const connected = await runAsUser(MODERATOR, () => social.connectOrganizations(state, [ORG]));
    expect(connected).toMatchObject([{ platform: "linkedin", externalId: ORG, displayName: "Bugmole", status: "active" }]);
    await vi.waitFor(async () => expect((await account()).backfilledAt).not.toBeNull());

    // The backfill subscribed the admin for the Page's notifications and recorded when it ends.
    const put = li.of("PUT", "eventSubscriptions").at(-1)!;
    expect(put.path).toBe(`eventSubscriptions/(developerApplication:urn:li:developerApplication:212345678,user:${ADMIN},entity:${ORG},eventType:ORGANIZATION_SOCIAL_ACTION_NOTIFICATIONS)`);
    expect(JSON.parse(put.body!)).toEqual({ webhook: "https://missive.example.com/hooks/social/linkedin" });
    const a = await account();
    expect(Date.parse(a.webhookExpiresAt!)).toBeGreaterThan(Date.now() + 290 * DAY);
    expect(a.subscribedAt).not.toBeNull();
    expect(a.state).toMatchObject({ subscriptionStatus: "active", subscriptionError: null, grantExpiresAt: expect.any(String) });

    const { rows } = await admin.query("SELECT credentials::text AS c FROM connectors WHERE provider = 'linkedin'");
    expect(rows).toHaveLength(1);
    expect(rows[0].c).not.toContain(ACCESS);
    expect(rows[0].c).not.toContain(REFRESH);
    for (const c of li.calls) {
      expect(c.url).not.toContain(ACCESS);
      expect(c.url).not.toContain(REFRESH);
      expect(c.url).not.toContain(SECRET);
    }
  });

  it("files the backfill into threads per top-level comment, under each post, with our own reply outbound", async () => {
    const detail = await runAsUser(MEMBER, () => social.thread(team, thread1()));
    expect(detail.thread).toMatchObject({ platform: "linkedin", kind: "comment", postId: POST_1, postUrl: `https://www.linkedin.com/feed/update/${POST_1}/`, postExcerpt: "Bugmole 2.0 is out" });
    expect(detail.actions).toEqual(["reply", "comment", "delete"]);
    expect(detail.messages.map((m) => [m.providerMessageId, m.direction])).toEqual(
      expect.arrayContaining([
        [C1, "inbound"],
        [R1A, "inbound"],
        [R1B, "outbound"],
      ]),
    );
    expect(await count("SELECT count(*) AS n FROM missives WHERE thread_id = $1", [socialThreadId(team, "linkedin", C3)])).toBe(1);
  });

  it("dedupes: polling again files nothing twice", async () => {
    const before = await count("SELECT count(*) AS n FROM missives WHERE provider = 'linkedin'");
    await asTeam(async () => social.reconcile(await row(), true));
    expect(await count("SELECT count(*) AS n FROM missives WHERE provider = 'linkedin'")).toBe(before);
  });

  it("files a webhook comment (read through the API, so a reply lands in its thread), ignores likes, and skips a redelivery", async () => {
    expect(await events.handleLinkedIn(shifted(WEBHOOK), "evt-li1")).toMatchObject({ entries: 2, routed: 2, duplicates: 0, unrouted: 0 });
    const read = li.of("GET", "socialActions").at(-1)!;
    expect(read.path).toBe(`socialActions/${POST_1}/comments/7300000000000000203`);
    const detail = await runAsUser(MEMBER, () => social.thread(team, thread1()));
    expect(detail.messages.find((m) => m.providerMessageId === C4_NEW)).toMatchObject({ direction: "inbound", body: "Where can I download it?" });
    // Every subscribed admin gets the same notificationId; LinkedIn retries for 8 hours.
    expect(await events.handleLinkedIn(shifted(WEBHOOK), "evt-li2")).toMatchObject({ routed: 0, duplicates: 2 });
    expect(await count("SELECT count(*) AS n FROM missives WHERE provider = 'linkedin' AND thread_id = $1", [thread1()])).toBe(4);
    // An organization nobody connected.
    expect(await events.handleLinkedIn({ ...WEBHOOK, notifications: [notification({ organizationalEntity: "urn:li:organization:5", notificationId: 1 })] }, "evt-li3")).toMatchObject({ unrouted: 1 });
  });

  it("files a comment from the webhook's own copy when LinkedIn won't show it, and marks a deleted one", async () => {
    const lost = "urn:li:comment:(urn:li:activity:7300000000000000101,7300000000000000299)";
    const n = notification({ notificationId: 4406100, decoratedGeneratedActivity: { comment: { entity: lost, owner: "urn:li:person:p9", object: POST_1, text: "Hidden from the API" } } });
    await events.handleLinkedIn({ ...WEBHOOK, notifications: [n] }, "evt-li4");
    expect(await count("SELECT count(*) AS n FROM missives WHERE id = $1", [socialMissiveId(team, "linkedin", lost)])).toBe(1);
    await events.handleLinkedIn({ ...WEBHOOK, notifications: [{ ...n, notificationId: 4406101, action: "COMMENT_DELETE" }] }, "evt-li5");
    const { rows } = await asTeam(() => pg.query("SELECT status FROM missives WHERE id = $1", [socialMissiveId(team, "linkedin", lost)]));
    expect(rows[0].status).toBe("deleted");
  });

  it("replies as the organization, and keeps who sent it when the poll brings the reply back", async () => {
    const sent = await runAsUser(MEMBER, () => social.act(team, thread1(), { kind: "reply", text: "Download it from bugmole.com", clientKey: "li-reply-0001" }));
    expect(sent).toMatchObject({ state: "sent", createdBy: MEMBER.id });
    const post = li.of("POST", "socialActions").at(-1)!;
    expect(post.path).toBe(`socialActions/${C1}/comments`);
    expect(JSON.parse(post.body!)).toEqual({ actor: ORG, object: POST_1, message: { text: "Download it from bugmole.com" }, parentComment: C1 });
    li.state.extra.push({ id: parseCommentUrn(sent.platformId)!.commentId, commentUrn: sent.platformId, actor: ORG, object: POST_1, parentComment: C1, message: { text: "Download it from bugmole.com" }, created: { time: Date.now() } });
    await asTeam(async () => social.reconcile(await row()));
    const detail = await runAsUser(MEMBER, () => social.thread(team, thread1()));
    expect(detail.messages.filter((m) => m.providerMessageId === sent.platformId)).toMatchObject([{ direction: "outbound", sentBy: MEMBER.id, body: "Download it from bugmole.com" }]);
    await expect(runAsUser(MEMBER, () => social.act(team, thread1(), { kind: "reply", text: "x".repeat(1300) }))).rejects.toThrow(/at most 1,250/);
    await expect(runAsUser(MEMBER, () => social.act(team, thread1(), { kind: "hide", messageId: C1 }))).rejects.toThrow(/can't do that/);
  });

  it("comments on a post as the organization (a new thread)", async () => {
    const a = await row();
    const sent = await runAsUser(MEMBER, () => social.commentOnPost(team, a.id, POST_1, "Thanks for all the feedback!", "li-comment-0001"));
    expect(sent.state).toBe("sent");
    expect(li.of("POST", "socialActions").at(-1)!.path).toBe(`socialActions/${POST_1}/comments`);
    expect(await count("SELECT count(*) AS n FROM missives WHERE id = $1", [socialMissiveId(team, "linkedin", sent.platformId!)])).toBe(1);
  });

  it("deletes only the organization's own comments, and only moderators delete", async () => {
    await expect(runAsUser(MEMBER, () => social.act(team, thread1(), { kind: "delete", messageId: R1B }))).rejects.toMatchObject({ status: 403 });
    await expect(runAsUser(MODERATOR, () => social.act(team, thread1(), { kind: "delete", messageId: R1A }))).rejects.toThrow(/own comments/);
    expect((await runAsUser(MODERATOR, () => social.act(team, thread1(), { kind: "delete", messageId: R1B }))).state).toBe("sent");
    const del = li.of("DELETE", "socialActions").at(-1)!;
    expect(del.path).toBe(`socialActions/${POST_1}/comments/7300000000000000212`);
    expect(del.query).toBe(`actor=${encodeURIComponent(ORG)}`);
    const detail = await runAsUser(MEMBER, () => social.thread(team, thread1()));
    expect(detail.messages.find((m) => m.providerMessageId === R1B)).toMatchObject({ status: "deleted" });
  });

  it("a lapsed grant blocks the send and asks for a reconnect; reconnecting sends it", async () => {
    li.state.failNextComment = true;
    li.state.refuseRefresh = true;
    const blocked = await runAsUser(MEMBER, () => social.act(team, thread1(), { kind: "reply", text: "Hello again", clientKey: "li-reply-0002" }));
    // The platform's own code is kept (here the token endpoint's invalid_grant); the class is what reconnecting looks for.
    expect(blocked).toMatchObject({ state: "blocked", errorCode: "invalid_grant" });
    expect(await account()).toMatchObject({ status: "needs_reauth" });
    li.state.refuseRefresh = false;

    const { url: consent } = await runAsUser(MODERATOR, () => social.linkedinAuthorize(team));
    const state = new URL(consent).searchParams.get("state")!;
    await runAsUser(MODERATOR, () => social.linkedinCallback("code-3", state));
    await runAsUser(MODERATOR, () => social.connectOrganizations(state, [ORG]));
    expect(await asTeam(() => outbox.get(blocked.id))).toMatchObject({ state: "pending", errorCode: null });
    await asTeam(() => social.deliverDue());
    expect(await asTeam(() => outbox.get(blocked.id))).toMatchObject({ state: "sent" });
  });

  it("reconnecting re-queues every send blocked for auth, whatever the platform's code (Meta 190, Google invalid_grant, legacy rows), and nothing else", async () => {
    const a = await row();
    const block = async (key: string, outcome: { kind: "auth" | "policy"; code: string }) =>
      asTeam(async () => {
        const queued = await outbox.enqueue({ accountId: a.id, threadId: null, kind: "comment", payload: { targetId: POST_1, text: key }, key: `${team}:${key}`, createdBy: MEMBER.id });
        const claimed = (await outbox.claim(queued.id))!;
        return outbox.finish(claimed, { ok: false, ...outcome, message: "refused" });
      });
    const meta = await block("blk-meta-190", { kind: "auth", code: "190/463" });
    const google = await block("blk-google", { kind: "auth", code: "invalid_grant" });
    const plain = await block("blk-auth", { kind: "auth", code: "auth" });
    const policy = await block("blk-policy", { kind: "policy", code: "190" });
    const legacy = await block("blk-legacy", { kind: "auth", code: "65601" });
    // A row blocked before migration 042: no error_kind, only the reason text.
    await admin.query("UPDATE social_outbox SET error_kind = NULL WHERE id = $1", [legacy.id]);
    expect([meta, google, plain, policy].map((r) => r.state)).toEqual(["blocked", "blocked", "blocked", "blocked"]);
    expect(legacy.lastError).toBe(AUTH_BLOCK_REASON);
    // Before the fix only "blk-auth" came back.
    expect(await asTeam(() => outbox.retryBlockedAuth(a.id))).toBe(4);
    const after = await asTeam(async () => Promise.all([meta, google, plain, policy, legacy].map((r) => outbox.get(r.id))));
    expect(after.map((r) => r!.state)).toEqual(["pending", "pending", "pending", "blocked", "pending"]);
    for (const r of [meta, google, plain, legacy]) await admin.query("DELETE FROM social_outbox WHERE id = $1", [r.id]);
  });

  it("disconnecting removes the webhook subscription and the stored tokens, and keeps the conversations", async () => {
    const a = await account();
    expect(li.subscriptions.size).toBe(1);
    await runAsUser(MODERATOR, () => social.disconnect(team, a.id));
    expect(li.subscriptions.size).toBe(0);
    expect((await runAsUser(MEMBER, () => social.accounts(team))).filter((x) => x.platform === "linkedin")).toHaveLength(0);
    expect((await admin.query("SELECT count(*) AS n FROM connectors WHERE provider = 'linkedin'")).rows[0].n).toBe("0");
    expect(await count("SELECT count(*) AS n FROM missives WHERE id = $1", [socialMissiveId(team, "linkedin", C1)])).toBe(1);
  });
});
