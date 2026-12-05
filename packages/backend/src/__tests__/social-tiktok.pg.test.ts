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
import { SocialOutbox } from "../social/social-outbox";
import { TeamsService } from "../social/teams.service";
import { TikTokAdapter } from "../social/tiktok.adapter";
import { BUSINESS, C1, C2, C4_NEW, COMMENT_C4, COMMENTS, NOW, OTHER_BUSINESS, R1A, R1B_OURS, REPLIES, TOKEN_INVALID, USERNAME, VIDEO_1, VIDEOS, webhook } from "./fixtures/tiktok";

/**
 * Phase 6 end to end on a real Postgres (TEST_DATABASE_URL, a throwaway
 * database): a TikTok business account connected through TikTok's sign-in,
 * the app's comment webhook subscribed, the poller and the comment.update
 * webhook filing comments (deduplicated, our own matched to who sent them),
 * replies, hides and deletes as the account, a lapsed grant asking for a
 * reconnect and reconnecting re-queueing the blocked send. TikTok is faked;
 * nothing leaves the machine.
 */
const url = process.env.TEST_DATABASE_URL;
const adminUrl = process.env.TEST_ADMIN_DATABASE_URL ?? url;

const MEMBER = { id: "e9000000-0000-4000-8000-000000000001", email: "member@example.test" };
const MODERATOR = { id: "e9000000-0000-4000-8000-000000000002", email: "mod@example.test" };
const PEOPLE = [MEMBER, MODERATOR];
const GROUP = "ea000000-0000-4000-8000-000000000001";
const ACCESS = "act.access-token-for-tt-pg-tests";
const REFRESH = "rft.refresh-token-for-tt-pg-tests";
const SECRET = "test-pg-tiktok-secret-not-real";

type Call = { method: string; path: string; params: Record<string, string>; body: Record<string, any> | undefined; token: string | undefined; url: string };

/** Fixture times are relative to NOW; the database's are real: move them to today. */
const shifted = <T>(value: T): T => {
  const delta = Math.floor((Date.now() - NOW) / 1000);
  return JSON.parse(JSON.stringify(value), (k, v) => (k === "create_time" && typeof v === "string" ? String(Number(v) + delta) : v));
};

function tiktok() {
  const calls: Call[] = [];
  const state = { failNextReply: false, refuseRefresh: false, scope: "user.info.basic,video.list,comment.list,comment.list.manage", extraReplies: [] as unknown[] };
  let n = 0;
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = u.pathname.replace(/^\/open_api\/v1\.3\//, "").replace(/\/$/, "");
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, params: Object.fromEntries(u.searchParams), body, token: headers["access-token"], url: String(input) });
    const ok = (data: unknown) => new Response(JSON.stringify({ code: 0, message: "OK", request_id: "r", data }));
    const err = (e: unknown) => new Response(JSON.stringify(e));
    if (path === "tt_user/oauth2/token") return ok({ access_token: ACCESS, expires_in: 86_400, open_id: BUSINESS, refresh_token: REFRESH, refresh_token_expires_in: 31_536_000, scope: state.scope });
    if (path === "tt_user/oauth2/refresh_token") return state.refuseRefresh ? err({ code: 40107, message: "refresh_token is expired", data: {} }) : ok({ access_token: `${ACCESS}-fresh`, expires_in: 86_400, open_id: BUSINESS, refresh_token: `${REFRESH}-2`, refresh_token_expires_in: 31_000_000 });
    if (path === "tt_user/oauth2/revoke") return ok({});
    if (path === "business/get") return ok({ username: USERNAME, display_name: "Bugmole" });
    if (path === "business/webhook/update") return ok({});
    if (path === "business/video/list") return new Response(JSON.stringify(shifted(VIDEOS)));
    if (path === "business/comment/list") {
      const ids = u.searchParams.get("comment_ids");
      if (ids) return ok({ comments: JSON.parse(ids).includes(C4_NEW) ? [shifted(COMMENT_C4)] : [], has_more: false });
      return new Response(JSON.stringify(shifted(COMMENTS[u.searchParams.get("video_id")!] ?? { code: 0, data: { comments: [] } })));
    }
    if (path === "business/comment/reply/list") {
      const page = shifted(REPLIES[u.searchParams.get("comment_id")!] ?? { code: 0, data: { comments: [] } }) as { data: { comments: unknown[] } };
      if (u.searchParams.get("comment_id") === C1) page.data.comments.unshift(...state.extraReplies);
      return new Response(JSON.stringify(page));
    }
    if (path === "business/comment/reply/create" || path === "business/comment/create") {
      if (state.failNextReply) {
        state.failNextReply = false;
        return err(TOKEN_INVALID);
      }
      return ok({ comment_id: `790000000000000${++n}` });
    }
    if (path.startsWith("business/comment/")) return ok({});
    return err({ code: 40002, message: "Unknown endpoint", data: {} });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls, state, of: (method: string, path: string) => calls.filter((c) => c.method === method && c.path === path) };
}

describe.skipIf(!url)("TikTok in a team inbox (Postgres)", () => {
  let pg: PostgresService;
  let admin: Pool;
  let team: string;
  let social: SocialService;
  let store: SocialStore;
  let outbox: SocialOutbox;
  let events: SocialEventsService;
  let tt: ReturnType<typeof tiktok>;
  const asTeam = <T>(fn: () => Promise<T>) => runAsTeam(team, null, fn);
  const count = (sql: string, params: unknown[] = []) => asTeam(async () => Number((await pg.query(sql, params)).rows[0].n));
  const thread1 = () => socialThreadId(team, "tiktok", C1);
  const account = async () => (await runAsUser(MEMBER, () => social.accounts(team))).find((a) => a.platform === "tiktok")!;
  const row = async () => (await asTeam(() => store.accounts())).find((a) => a.platform === "tiktok")!;
  const signIn = async (code: string) => {
    const { url: consent } = await runAsUser(MODERATOR, () => social.tiktokAuthorize(team));
    const state = new URL(consent).searchParams.get("state")!;
    return { state, back: await runAsUser(MODERATOR, () => social.tiktokCallback(code, state)) };
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    process.env.MISSIVE_DATA_KEY ??= "test-key-0123456789abcdef0123456789abcdef";
    process.env.TIKTOK_APP_ID = "7350000000000000009";
    process.env.TIKTOK_APP_SECRET = SECRET;
    process.env.TIKTOK_WEBHOOK_URL = "https://missive.example.com/hooks/social/tiktok";
    process.env.APP_URL = "https://missive.example.com";
    for (const m of ["log", "warn", "error"] as const) vi.spyOn(Logger.prototype, m).mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    pg = new PostgresService();
    await pg.onModuleInit();
    admin = new Pool({ connectionString: adminUrl, max: 2 });

    await cleanUp();
    await admin.query("INSERT INTO domains (name) VALUES ('tiktok-test.example') ON CONFLICT DO NOTHING");
    for (const p of PEOPLE) await admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [p.id, `${p.id}@example.test`]);
    await admin.query("INSERT INTO mail_groups (id, address, address_bidx, domain, name) VALUES ($1, 'tt@tiktok-test.example', 'tiktok-test-bidx', 'tiktok-test.example', 'TT')", [GROUP]);
    await admin.query("INSERT INTO mail_group_members (group_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'moderator')", [GROUP, MEMBER.id, MODERATOR.id]);
    team = (await pg.systemQuery("SELECT create_team_inbox($1, 'TT') AS id", [GROUP])).rows[0].id;

    const storage = new StorageService(pg);
    store = new SocialStore(pg, storage);
    outbox = new SocialOutbox(pg);
    social = new SocialService(store, outbox, new ConnectorStore(pg), storage, new TeamsService(pg), new EventEmitter2());
    events = new SocialEventsService(pg, store, social);
    tt = tiktok();
    social.register(new TikTokAdapter(tt.fetchImpl));
    social.fetchTikTok = tt.fetchImpl;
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
    await admin.query("DELETE FROM social_accounts WHERE external_id = ANY($1::text[])", [[BUSINESS, OTHER_BUSINESS]]);
    await admin.query("DELETE FROM users WHERE id IN (SELECT id FROM team_inboxes WHERE group_id = $1)", [GROUP]);
    await admin.query("DELETE FROM mail_groups WHERE id = $1", [GROUP]);
    await admin.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [PEOPLE.map((p) => p.id)]);
  }

  afterAll(async () => {
    for (const k of ["TIKTOK_APP_ID", "TIKTOK_APP_SECRET", "TIKTOK_WEBHOOK_URL"]) delete process.env[k];
    vi.restoreAllMocks();
    if (admin) await cleanUp().catch(() => undefined);
    await pg?.pool.end();
    await admin?.end();
  });

  it("only owners and moderators start a TikTok sign-in, and a stranger's callback is refused", async () => {
    await expect(runAsUser(MEMBER, () => social.tiktokAuthorize(team))).rejects.toMatchObject({ status: 403 });
    const { url: consent } = await runAsUser(MODERATOR, () => social.tiktokAuthorize(team));
    expect(new URL(consent).searchParams.get("scope")).toBe("user.info.basic,video.list,comment.list,comment.list.manage");
    const state = new URL(consent).searchParams.get("state")!;
    expect(await runAsUser(MEMBER, () => social.tiktokCallback("code-x", state))).toContain("social_error=");
    expect(tt.of("POST", "tt_user/oauth2/token")).toHaveLength(0);
  });

  it("refuses a sign-in that didn't grant comment management", async () => {
    tt.state.scope = "user.info.basic,video.list,comment.list";
    const { back } = await signIn("code-1");
    tt.state.scope = "user.info.basic,video.list,comment.list,comment.list.manage";
    expect(decodeURIComponent(back)).toMatch(/read and manage your TikTok comments/);
  });

  it("connects the account: trades the code, names it, stores the tokens sealed, subscribes the app's webhook, backfills", async () => {
    const { state, back } = await signIn("auth-code-2");
    expect(back).toBe(`/settings?tiktok_pick=${encodeURIComponent(state)}#social-accounts`);
    expect(tt.of("POST", "tt_user/oauth2/token").at(-1)!.body).toMatchObject({ grant_type: "authorization_code", auth_code: "auth-code-2", redirect_uri: "https://missive.example.com/api/v1/social/tiktok/callback/" });
    expect(await runAsUser(MODERATOR, () => social.pendingTikTokAccounts(state))).toEqual({ teamId: team, accounts: [{ id: BUSINESS, name: "@bugmole" }] });
    expect(() => runAsUser(MEMBER, () => social.pendingTikTokAccounts(state))).toThrow(/expired/);
    const connected = await runAsUser(MODERATOR, () => social.connectTikTokAccounts(state, [BUSINESS]));
    expect(connected).toMatchObject([{ platform: "tiktok", externalId: BUSINESS, displayName: "@bugmole", status: "active" }]);
    await vi.waitFor(async () => expect((await account()).backfilledAt).not.toBeNull());

    expect(tt.of("POST", "business/webhook/update").at(-1)!.body).toEqual({ app_id: "7350000000000000009", secret: SECRET, event_type: "COMMENT", callback_url: "https://missive.example.com/hooks/social/tiktok" });
    const a = await account();
    expect(a.subscribedAt).not.toBeNull();
    expect(a.state).toMatchObject({ username: USERNAME, subscriptionStatus: "active", subscriptionError: null, grantExpiresAt: expect.any(String) });
    // The app secret is server-side only: never shown to the web app.
    expect(JSON.stringify(a)).not.toContain(SECRET);

    const { rows } = await admin.query("SELECT credentials::text AS c FROM connectors WHERE provider = 'tiktok'");
    expect(rows).toHaveLength(1);
    expect(rows[0].c).not.toContain(ACCESS);
    expect(rows[0].c).not.toContain(REFRESH);
    for (const c of tt.calls) {
      expect(c.url).not.toContain(ACCESS);
      expect(c.url).not.toContain(REFRESH);
      expect(c.url).not.toContain(SECRET);
    }
  });

  it("files the backfill into threads per top-level comment, under each video, with our own reply outbound", async () => {
    const detail = await runAsUser(MEMBER, () => social.thread(team, thread1()));
    expect(detail.thread).toMatchObject({ platform: "tiktok", kind: "comment", postId: VIDEO_1, postUrl: `https://www.tiktok.com/@bugmole/video/${VIDEO_1}`, postExcerpt: expect.stringContaining("Bugmole 2.0") });
    expect(detail.actions).toEqual(["reply", "comment", "hide", "delete", "like"]);
    expect(detail.messages.map((m) => [m.providerMessageId, m.direction])).toEqual(
      expect.arrayContaining([
        [C1, "inbound"],
        [R1A, "inbound"],
        [R1B_OURS, "outbound"],
      ]),
    );
    expect(await count("SELECT count(*) AS n FROM missives WHERE thread_id = $1", [socialThreadId(team, "tiktok", C2)])).toBe(1);
  });

  it("dedupes: polling again files nothing twice", async () => {
    const before = await count("SELECT count(*) AS n FROM missives WHERE provider = 'tiktok'");
    await asTeam(async () => social.reconcile(await row(), true));
    expect(await count("SELECT count(*) AS n FROM missives WHERE provider = 'tiktok'")).toBe(before);
  });

  it("files a comment.update (read through the API for the name), skips a redelivery, and ignores another account", async () => {
    expect(await events.handleTikTok(shifted(webhook()), "evt-tt1")).toMatchObject({ entries: 1, routed: 1, duplicates: 0 });
    expect(tt.of("GET", "business/comment/list").at(-1)!.params.comment_ids).toBe(`["${C4_NEW}"]`);
    const thread = await runAsUser(MEMBER, () => social.thread(team, socialThreadId(team, "tiktok", C4_NEW)));
    expect(thread.messages).toMatchObject([{ providerMessageId: C4_NEW, direction: "inbound", body: "Where can I download it?", from: { name: "Fan Two" } }]);
    expect(await events.handleTikTok(shifted(webhook()), "evt-tt2")).toMatchObject({ routed: 0, duplicates: 1 });
    expect(await count("SELECT count(*) AS n FROM missives WHERE id = $1", [socialMissiveId(team, "tiktok", C4_NEW)])).toBe(1);
    expect(await events.handleTikTok(webhook({ openId: OTHER_BUSINESS }), "evt-tt3")).toMatchObject({ unrouted: 1 });
    expect(await events.handleTikTok({ event: "authorization.removed", user_openid: BUSINESS }, "evt-tt4")).toMatchObject({ entries: 0 });
  });

  it("files the event's own copy when TikTok won't show the comment, then hides, shows and removes it as the events say", async () => {
    const lost = "7247303576418566999";
    await events.handleTikTok(webhook({ commentId: lost, text: "Not in the API" }), "evt-tt5");
    const id = socialMissiveId(team, "tiktok", lost);
    expect(await count("SELECT count(*) AS n FROM missives WHERE id = $1", [id])).toBe(1);
    const hiddenIds = async () => (await asTeam(() => store.socialThread(socialThreadId(team, "tiktok", lost))))!.hiddenIds;
    await events.handleTikTok(webhook({ commentId: lost, action: "set_to_hidden", timestamp: NOW }), "evt-tt6");
    expect(await hiddenIds()).toEqual([lost]);
    await events.handleTikTok(webhook({ commentId: lost, action: "set_to_public", timestamp: NOW + 1 }), "evt-tt7");
    expect(await hiddenIds()).toEqual([]);
    await events.handleTikTok(webhook({ commentId: lost, action: "delete", timestamp: NOW + 2 }), "evt-tt8");
    const { rows } = await asTeam(() => pg.query("SELECT status FROM missives WHERE id = $1", [id]));
    expect(rows[0].status).toBe("deleted");
  });

  it("replies under the top-level comment, and keeps who sent it when the webhook and the poll bring it back", async () => {
    const sent = await runAsUser(MEMBER, () => social.act(team, thread1(), { kind: "reply", text: "Download it from bugmole.com", clientKey: "tt-reply-0001" }));
    expect(sent).toMatchObject({ state: "sent", createdBy: MEMBER.id });
    expect(tt.of("POST", "business/comment/reply/create").at(-1)!.body).toEqual({ business_id: BUSINESS, video_id: VIDEO_1, comment_id: C1, text: "Download it from bugmole.com" });
    // The echo arrives as a webhook (no owner flag in it): matched to the outbox, so it stays ours.
    await events.handleTikTok(webhook({ commentId: sent.platformId!, parentId: C1, text: "Download it from bugmole.com", timestamp: Date.now() }), "evt-tt9");
    tt.state.extraReplies.push({ comment_id: sent.platformId, video_id: VIDEO_1, parent_comment_id: C1, create_time: String(Math.floor(Date.now() / 1000)), text: "Download it from bugmole.com", owner: true, replies: 0, status: "PUBLIC" });
    await asTeam(async () => social.reconcile(await row()));
    const detail = await runAsUser(MEMBER, () => social.thread(team, thread1()));
    expect(detail.messages.filter((m) => m.providerMessageId === sent.platformId)).toMatchObject([{ direction: "outbound", sentBy: MEMBER.id, body: "Download it from bugmole.com" }]);
    await expect(runAsUser(MEMBER, () => social.act(team, thread1(), { kind: "reply", text: "x".repeat(1201) }))).rejects.toThrow(/at most 1,200/);
    await expect(runAsUser(MEMBER, () => social.act(team, thread1(), { kind: "dm", text: "hi" }))).rejects.toThrow(/can't do that/);
  });

  it("hides anyone's comment and deletes only the account's own; only moderators do either", async () => {
    await expect(runAsUser(MEMBER, () => social.act(team, thread1(), { kind: "hide", messageId: R1A }))).rejects.toMatchObject({ status: 403 });
    expect((await runAsUser(MODERATOR, () => social.act(team, thread1(), { kind: "hide", messageId: R1A }))).state).toBe("sent");
    expect(tt.of("POST", "business/comment/hide").at(-1)!.body).toEqual({ business_id: BUSINESS, video_id: VIDEO_1, comment_id: R1A, action: "HIDE" });
    await expect(runAsUser(MODERATOR, () => social.act(team, thread1(), { kind: "delete", messageId: R1A }))).rejects.toThrow(/own comments/);
    expect((await runAsUser(MODERATOR, () => social.act(team, thread1(), { kind: "delete", messageId: R1B_OURS }))).state).toBe("sent");
    expect(tt.of("POST", "business/comment/delete").at(-1)!.body).toEqual({ business_id: BUSINESS, comment_id: R1B_OURS });
    const detail = await runAsUser(MEMBER, () => social.thread(team, thread1()));
    expect(detail.messages.find((m) => m.providerMessageId === R1B_OURS)).toMatchObject({ status: "deleted" });
    expect(detail.messages.find((m) => m.providerMessageId === R1A)).toMatchObject({ hidden: true });
  });

  it("comments on a video as the account (a new thread)", async () => {
    const a = await row();
    const sent = await runAsUser(MEMBER, () => social.commentOnPost(team, a.id, VIDEO_1, "Thanks for all the feedback!", "tt-comment-0001"));
    expect(sent.state).toBe("sent");
    expect(tt.of("POST", "business/comment/create").at(-1)!.body).toEqual({ business_id: BUSINESS, video_id: VIDEO_1, text: "Thanks for all the feedback!" });
    expect(await count("SELECT count(*) AS n FROM missives WHERE id = $1", [socialMissiveId(team, "tiktok", sent.platformId!)])).toBe(1);
  });

  it("a lapsed grant blocks the send and asks for a reconnect; reconnecting sends it", async () => {
    tt.state.failNextReply = true;
    tt.state.refuseRefresh = true;
    const blocked = await runAsUser(MEMBER, () => social.act(team, thread1(), { kind: "reply", text: "Hello again", clientKey: "tt-reply-0002" }));
    // The platform's own code is kept (the refresh endpoint's 40107); the class is what reconnecting looks for.
    expect(blocked).toMatchObject({ state: "blocked", errorCode: "40107" });
    expect(await account()).toMatchObject({ status: "needs_reauth" });
    tt.state.refuseRefresh = false;
    const { state } = await signIn("auth-code-3");
    await runAsUser(MODERATOR, () => social.connectTikTokAccounts(state, [BUSINESS]));
    expect(await asTeam(() => outbox.get(blocked.id))).toMatchObject({ state: "pending", errorCode: null });
    await asTeam(() => social.deliverDue());
    expect(await asTeam(() => outbox.get(blocked.id))).toMatchObject({ state: "sent" });
  });

  it("disconnecting revokes the grant and removes the stored tokens, and keeps the conversations", async () => {
    const a = await account();
    await runAsUser(MODERATOR, () => social.disconnect(team, a.id));
    expect(tt.of("POST", "tt_user/oauth2/revoke").at(-1)!.body).toMatchObject({ client_id: "7350000000000000009", client_secret: SECRET, access_token: expect.stringMatching(/^act\./) });
    expect((await runAsUser(MEMBER, () => social.accounts(team))).filter((x) => x.platform === "tiktok")).toHaveLength(0);
    expect((await admin.query("SELECT count(*) AS n FROM connectors WHERE provider = 'tiktok'")).rows[0].n).toBe("0");
    expect(await count("SELECT count(*) AS n FROM missives WHERE id = $1", [socialMissiveId(team, "tiktok", C1)])).toBe(1);
  });
});
