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
import { SocialStore, socialMissiveId, socialThreadId } from "../social/social-store";
import { SocialOutbox } from "../social/social-outbox";
import { TeamsService } from "../social/teams.service";
import { FacebookAdapter } from "../social/facebook.adapter";
import { MessengerAdapter } from "../social/messenger.adapter";
import { InstagramAdapter } from "../social/instagram.adapter";
import {
  COMMENT,
  GRAPH_IG_COMMENTS,
  GRAPH_MEDIA,
  IG_IMAGE_DM,
  IG_PAGE_ID,
  IG_TEXT_DM,
  IG_UNSEND,
  IG_USER_ID,
  IGSID,
  LINKED_IG,
  MEDIA_ID,
  REPLY,
  commentsBody,
  igEcho,
  messagesBody,
  ownReply,
} from "./fixtures/instagram";

/**
 * Phase 3 end to end on a real Postgres (TEST_DATABASE_URL, a throwaway
 * database): a Page connected with its linked Instagram account, IG comments
 * and DMs filed from the `instagram` webhook and deduplicated, replies,
 * hide/delete, the DM window, echoes matched to who sent them, and one
 * private reply per comment. The Graph API is faked; nothing leaves the machine.
 */
const url = process.env.TEST_DATABASE_URL;
const adminUrl = process.env.TEST_ADMIN_DATABASE_URL ?? url;

const MEMBER = { id: "e3000000-0000-4000-8000-000000000001", email: "member@example.test" };
const MODERATOR = { id: "e3000000-0000-4000-8000-000000000002", email: "mod@example.test" };
const PEOPLE = [MEMBER, MODERATOR];
const GROUP = "e4000000-0000-4000-8000-000000000001";
const TOKEN = "EAAB-page-token-for-ig-pg-tests";
const DM_KEY = `${IG_USER_ID}:${IGSID}`;
const TOP = "17860000000000001";

/** The fixture comments moved to "now" (as if read on 2026-12-05 09:00 UTC), so the 14-day backfill window keeps working on any date. */
function recentComments() {
  const shift = Date.now() - Date.parse("2026-12-05T09:00:00Z");
  const move = (c: any): any => ({
    ...c,
    timestamp: c.timestamp && new Date(Date.parse(c.timestamp) + shift).toISOString(),
    ...(c.replies ? { replies: { data: c.replies.data.map(move) } } : {}),
  });
  return { data: GRAPH_IG_COMMENTS.data.map(move) };
}

function graph() {
  const calls: { method: string; path: string; query: URLSearchParams; body: any; auth: string | undefined }[] = [];
  let n = 0;
  const hooks = { beforeSend: null as null | ((body: any, mid: string) => Promise<void>) };
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    const path = u.pathname.replace(/^\/v\d+\.\d+\//, "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, query: u.searchParams, body, auth: (init?.headers as Record<string, string> | undefined)?.authorization });
    let json: unknown = { data: [] };
    if (method === "GET" && path === IG_PAGE_ID) json = LINKED_IG;
    else if (method === "GET" && path === MEDIA_ID) json = GRAPH_MEDIA.data[0];
    else if (method === "GET" && path === IGSID) json = { name: "Jane Trinh", username: "jane.trinh" };
    else if (method === "GET" && path === `${IG_USER_ID}/media`) json = { data: [GRAPH_MEDIA.data[0]] };
    else if (method === "GET" && path === `${MEDIA_ID}/comments`) json = recentComments();
    else if (method === "POST" && path.endsWith("/replies")) json = { id: `178600000000009${++n}` };
    else if (method === "POST" && path === `${IG_PAGE_ID}/messages`) {
      const mid = `aWdfZAsent${++n}`;
      if (hooks.beforeSend) await hooks.beforeSend(body, mid);
      json = { recipient_id: body.recipient.id ?? IGSID, message_id: mid };
    } else if (method === "POST" || method === "DELETE") json = { success: true };
    return new Response(JSON.stringify(json), { status: 200 });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls, hooks };
}

describe.skipIf(!url)("Instagram in a team inbox (Postgres)", () => {
  let pg: PostgresService;
  let admin: Pool;
  let team: string;
  let social: SocialService;
  let events: SocialEventsService;
  let store: SocialStore;
  let api: ReturnType<typeof graph>;
  const commentThread = () => socialThreadId(team, "instagram", TOP);
  const dmThread = () => socialThreadId(team, "instagram", DM_KEY);
  const asTeam = <T>(fn: () => Promise<T>) => runAsTeam(team, null, fn);
  const count = (sql: string, params: unknown[] = []) => asTeam(async () => Number((await pg.query(sql, params)).rows[0].n));
  const setLastInbound = (hoursAgo: number) =>
    admin.query("UPDATE social_threads SET last_inbound_at = NOW() - make_interval(secs => $2) WHERE id = $1", [dmThread(), hoursAgo * 3600]);
  const igAccount = async () => (await runAsUser(MEMBER, () => social.accounts(team))).find((a) => a.platform === "instagram")!;

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    process.env.MISSIVE_DATA_KEY ??= "test-key-0123456789abcdef0123456789abcdef";
    process.env.META_INSTAGRAM = "1";
    for (const m of ["log", "warn", "error"] as const) vi.spyOn(Logger.prototype, m).mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    pg = new PostgresService();
    await pg.onModuleInit();
    admin = new Pool({ connectionString: adminUrl, max: 2 });

    await cleanUp();
    await admin.query("INSERT INTO domains (name) VALUES ('instagram-test.example') ON CONFLICT DO NOTHING");
    for (const p of PEOPLE) await admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [p.id, `${p.id}@example.test`]);
    await admin.query("INSERT INTO mail_groups (id, address, address_bidx, domain, name) VALUES ($1, 'ig@instagram-test.example', 'instagram-test-bidx', 'instagram-test.example', 'IG')", [GROUP]);
    await admin.query("INSERT INTO mail_group_members (group_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'moderator')", [GROUP, MEMBER.id, MODERATOR.id]);
    team = (await pg.systemQuery("SELECT create_team_inbox($1, 'IG') AS id", [GROUP])).rows[0].id;

    const storage = new StorageService(pg);
    store = new SocialStore(pg, storage);
    social = new SocialService(store, new SocialOutbox(pg), new ConnectorStore(pg), storage, new TeamsService(pg), new EventEmitter2());
    api = graph();
    social.register(new FacebookAdapter(api.fetchImpl));
    social.register(new MessengerAdapter(api.fetchImpl));
    social.register(new InstagramAdapter(api.fetchImpl));
    social.fetchMedia = vi.fn(async () => new Response(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), { headers: { "content-type": "image/jpeg" } })) as unknown as typeof fetch;
    events = new SocialEventsService(pg, store, social);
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
    await admin.query("DELETE FROM social_accounts WHERE external_id = ANY($1::text[])", [[IG_PAGE_ID, IG_USER_ID]]);
    await admin.query("DELETE FROM users WHERE id IN (SELECT id FROM team_inboxes WHERE group_id = $1)", [GROUP]);
    await admin.query("DELETE FROM mail_groups WHERE id = $1", [GROUP]);
    await admin.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [PEOPLE.map((p) => p.id)]);
  }

  afterAll(async () => {
    delete process.env.META_INSTAGRAM;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    if (admin) await cleanUp().catch(() => undefined);
    await pg?.pool.end();
    await admin?.end();
  });

  it("connects the Page's linked Instagram account with the Page's connector and subscription", async () => {
    vi.stubGlobal("fetch", api.fetchImpl);
    await asTeam(() => social.connectFacebookPage({ id: IG_PAGE_ID, name: "Bugmole", accessToken: TOKEN, tasks: ["MODERATE", "MESSAGING"] }));
    vi.unstubAllGlobals();
    const lookup = api.calls.find((c) => c.method === "GET" && c.path === IG_PAGE_ID)!;
    expect(lookup.query.get("fields")).toBe("instagram_business_account{id,username,name}");
    expect(lookup.query.toString()).not.toContain(TOKEN);
    expect(lookup.auth).toBe(`Bearer ${TOKEN}`);
    const sub = api.calls.find((c) => c.path === `${IG_PAGE_ID}/subscribed_apps`)!;
    expect(sub.query.get("subscribed_fields")!.split(",")).toContain("feed");
    const accounts = await runAsUser(MEMBER, () => social.accounts(team));
    expect(accounts.map((a) => a.platform).sort()).toEqual(["facebook", "instagram", "messenger"]);
    const ig = accounts.find((a) => a.platform === "instagram")!;
    expect(ig).toMatchObject({ externalId: IG_USER_ID, name: "@bugmole", status: "active", state: { pageId: IG_PAGE_ID, username: "bugmole" } });
    expect(await count("SELECT count(DISTINCT connector_id) AS n FROM social_accounts WHERE external_id = ANY($1::text[])", [[IG_PAGE_ID, IG_USER_ID]])).toBe(1);
    // Let the connect's background backfill finish before the webhooks below.
    await vi.waitFor(async () => expect((await igAccount()).backfilledAt).not.toBeNull());
  });

  it("files a comment and its reply into one thread under the media, with the media's link and caption", async () => {
    expect(await events.handleMeta(commentsBody(COMMENT, REPLY), "evt-ig1")).toMatchObject({ routed: 1 });
    const detail = await runAsUser(MEMBER, () => social.thread(team, commentThread()));
    expect(detail.thread).toMatchObject({ platform: "instagram", kind: "comment", postId: MEDIA_ID, postUrl: "https://www.instagram.com/p/AbC123/", postExcerpt: "New colours are in." });
    expect(detail.messages.map((m) => m.providerMessageId)).toEqual(expect.arrayContaining([TOP, "17860000000000002"]));
    expect(detail.messages.every((m) => m.channel === "comment")).toBe(true);
    // Comment threads: reply, private reply, hide, delete. No like (the API can't), no DM.
    expect(detail.actions).toEqual(["reply", "private_reply", "hide", "delete"]);
  });

  it("dedupes: a redelivery, another delivery of the same comment and the reconciliation poll file once", async () => {
    expect(await events.handleMeta(commentsBody(COMMENT, REPLY), "evt-ig2")).toMatchObject({ duplicates: 1 });
    expect(await events.handleMeta(commentsBody(COMMENT), "evt-ig3")).toMatchObject({ routed: 1 });
    // A full 14-day re-read: the same two comments, plus the account's own reply (…003) that no webhook sent.
    await asTeam(async () => social.reconcile((await store.accounts()).find((a) => a.platform === "instagram")!, true));
    expect(await count("SELECT count(*) AS n FROM missives WHERE thread_id = $1", [commentThread()])).toBe(3);
    expect(await count("SELECT count(DISTINCT provider_message_id) AS n FROM missives WHERE thread_id = $1", [commentThread()])).toBe(3);
    const own = await asTeam(async () => socialMissiveId(team, "instagram", "17860000000000003"));
    expect(await count("SELECT count(*) AS n FROM missives WHERE id = $1 AND direction = 'outbound'", [own])).toBe(1);
  });

  it("replies as the account and keeps who sent it when the reply's webhook comes back", async () => {
    const sent = await runAsUser(MEMBER, () => social.act(team, commentThread(), { kind: "reply", text: "Yes, green is in!", clientKey: "ig-reply-0001" }));
    expect(sent).toMatchObject({ state: "sent", createdBy: MEMBER.id });
    const call = api.calls.filter((c) => c.path === `${TOP}/replies`).at(-1)!;
    expect(call).toMatchObject({ method: "POST", body: { message: "Yes, green is in!" } });
    await events.handleMeta(commentsBody(ownReply(sent.platformId!, "Yes, green is in!")), "evt-ig4");
    const detail = await runAsUser(MEMBER, () => social.thread(team, commentThread()));
    const mine = detail.messages.filter((m) => m.providerMessageId === sent.platformId);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ direction: "outbound", sentBy: MEMBER.id });
  });

  it("refuses like and an image reply; only moderators hide and delete", async () => {
    await expect(runAsUser(MEMBER, () => social.act(team, commentThread(), { kind: "like", messageId: TOP }))).rejects.toThrow(/can't do that/);
    await expect(runAsUser(MEMBER, () => social.act(team, commentThread(), { kind: "reply", imageUrl: "https://cdn.example.com/a.jpg" }))).rejects.toThrow(/text only/);
    await expect(runAsUser(MEMBER, () => social.act(team, commentThread(), { kind: "hide", messageId: "17860000000000002", hidden: true }))).rejects.toMatchObject({ status: 403 });
    const hidden = await runAsUser(MODERATOR, () => social.act(team, commentThread(), { kind: "hide", messageId: "17860000000000002", hidden: true }));
    expect(hidden.state).toBe("sent");
    expect(api.calls.at(-1)).toMatchObject({ method: "POST", path: "17860000000000002", body: { hide: true } });
    const removed = await runAsUser(MODERATOR, () => social.act(team, commentThread(), { kind: "delete", messageId: "17860000000000002" }));
    expect(removed.state).toBe("sent");
    expect(api.calls.at(-1)).toMatchObject({ method: "DELETE", path: "17860000000000002" });
    const detail = await runAsUser(MEMBER, () => social.thread(team, commentThread()));
    const m = detail.messages.find((x) => x.providerMessageId === "17860000000000002")!;
    expect(m).toMatchObject({ hidden: true, status: "deleted" });
  });

  it("files DMs into one thread per person, named once, with media copied; DM threads only send DMs", async () => {
    expect(await events.handleMeta(messagesBody(IG_TEXT_DM, IG_IMAGE_DM), "evt-ig5")).toMatchObject({ routed: 1 });
    const detail = await runAsUser(MEMBER, () => social.thread(team, dmThread()));
    expect(detail.thread).toMatchObject({ platform: "instagram", kind: "dm", authorName: "Jane Trinh", authorExternalId: IGSID });
    expect(detail.actions).toEqual(["dm"]);
    expect(detail.messages.map((m) => [m.direction, m.channel])).toEqual([
      ["inbound", "social"],
      ["inbound", "social"],
    ]);
    expect(api.calls.filter((c) => c.path === IGSID)).toHaveLength(1);
    const imageId = await asTeam(async () => socialMissiveId(team, "instagram", IG_IMAGE_DM.message.mid));
    expect(await count("SELECT count(*) AS n FROM attachments WHERE missive_id = $1", [imageId])).toBe(1);
    await expect(runAsUser(MODERATOR, () => social.act(team, dmThread(), { kind: "hide", messageId: IG_TEXT_DM.message.mid }))).rejects.toThrow(/can't do that/);
  });

  it("dedupes DMs on mid", async () => {
    expect(await events.handleMeta(messagesBody(IG_TEXT_DM), "evt-ig6")).toMatchObject({ routed: 1 });
    expect(await count("SELECT count(*) AS n FROM missives WHERE thread_id = $1", [dmThread()])).toBe(2);
  });

  it("sends a DM within 24 h through the Page and matches its echo by mid, keeping who sent it", async () => {
    await setLastInbound(2);
    const sent = await runAsUser(MEMBER, () => social.act(team, dmThread(), { kind: "dm", text: "Size M and L.", clientKey: "ig-dm-0001" }));
    expect(sent).toMatchObject({ state: "sent", createdBy: MEMBER.id });
    expect(api.calls.filter((c) => c.path === `${IG_PAGE_ID}/messages`).at(-1)!.body).toEqual({ recipient: { id: IGSID }, messaging_type: "RESPONSE", message: { text: "Size M and L." } });
    await events.handleMeta(messagesBody(igEcho(sent.platformId!, "Size M and L.")), "evt-ig7");
    const detail = await runAsUser(MEMBER, () => social.thread(team, dmThread()));
    expect(detail.messages.filter((m) => m.providerMessageId === sent.platformId)).toMatchObject([{ direction: "outbound", sentBy: MEMBER.id }]);
  });

  it("keeps who sent it when the echo beats the Send API's answer (no metadata on Instagram)", async () => {
    api.hooks.beforeSend = async (body, mid) => {
      await events.handleMeta(messagesBody(igEcho(mid, body.message.text)), `evt-ig-early-${mid}`);
    };
    const sent = await runAsUser(MODERATOR, () => social.act(team, dmThread(), { kind: "dm", text: "Ships tomorrow.", clientKey: "ig-dm-0002" }));
    api.hooks.beforeSend = null;
    const detail = await runAsUser(MEMBER, () => social.thread(team, dmThread()));
    expect(detail.messages.filter((m) => m.providerMessageId === sent.platformId)).toMatchObject([{ sentBy: MODERATOR.id }]);
  });

  it("enforces the window: HUMAN_AGENT past 24 h, nothing after 7 days, and the 1000-byte limit", async () => {
    await setLastInbound(30);
    await expect(runAsUser(MEMBER, () => social.act(team, dmThread(), { kind: "dm", text: "Untagged", clientKey: "ig-dm-0003" }))).rejects.toMatchObject({ status: 422 });
    const tagged = await runAsUser(MEMBER, () => social.act(team, dmThread(), { kind: "dm", text: "Following up", tag: "HUMAN_AGENT", clientKey: "ig-dm-0004" }));
    expect(tagged.state).toBe("sent");
    expect(api.calls.filter((c) => c.path === `${IG_PAGE_ID}/messages`).at(-1)!.body).toMatchObject({ messaging_type: "MESSAGE_TAG", tag: "HUMAN_AGENT" });
    await expect(runAsUser(MEMBER, () => social.act(team, dmThread(), { kind: "dm", text: "ộ".repeat(400), tag: "HUMAN_AGENT", clientKey: "ig-dm-0005" }))).rejects.toThrow(/1000 bytes/);
    await setLastInbound(24 * 8);
    const queued = await count("SELECT count(*) AS n FROM social_outbox");
    await expect(runAsUser(MEMBER, () => social.act(team, dmThread(), { kind: "dm", text: "Hello?", tag: "HUMAN_AGENT", clientKey: "ig-dm-0006" }))).rejects.toThrow(/7-day reply window is closed/);
    expect(await count("SELECT count(*) AS n FROM social_outbox")).toBe(queued);
  });

  it("marks an unsent DM deleted", async () => {
    await events.handleMeta(messagesBody(IG_UNSEND), "evt-ig8");
    const detail = await runAsUser(MEMBER, () => social.thread(team, dmThread()));
    expect(detail.messages.find((m) => m.providerMessageId === IG_UNSEND.message.mid)).toMatchObject({ status: "deleted" });
  });

  it("sends one private reply to a comment into the commenter's DM thread, and refuses a second", async () => {
    const before = api.calls.filter((c) => c.path === `${IG_PAGE_ID}/messages`).length;
    const sent = await runAsUser(MEMBER, () => social.act(team, commentThread(), { kind: "private_reply", text: "DM'd you the sizes" }));
    expect(sent).toMatchObject({ state: "sent", createdBy: MEMBER.id });
    const call = api.calls.filter((c) => c.path === `${IG_PAGE_ID}/messages`);
    expect(call).toHaveLength(before + 1);
    expect(call.at(-1)!.body).toEqual({ recipient: { comment_id: TOP }, message: { text: "DM'd you the sizes" } });
    const thread = await runAsUser(MEMBER, () => social.thread(team, commentThread()));
    expect(thread.thread.privateReplyAt).not.toBeNull();
    const dm = await runAsUser(MEMBER, () => social.thread(team, dmThread()));
    expect(dm.messages.filter((m) => m.providerMessageId === sent.platformId)).toMatchObject([{ direction: "outbound", body: "DM'd you the sizes", sentBy: MEMBER.id }]);
    await expect(runAsUser(MODERATOR, () => social.act(team, commentThread(), { kind: "private_reply", text: "Again" }))).rejects.toThrow(/already sent/);
    expect(api.calls.filter((c) => c.path === `${IG_PAGE_ID}/messages`)).toHaveLength(before + 1);
  });

  it("disconnecting Instagram keeps the Page subscribed for its comments and Messenger", async () => {
    const ig = await igAccount();
    vi.stubGlobal("fetch", api.fetchImpl);
    await runAsUser(MODERATOR, () => social.disconnect(team, ig.id));
    vi.unstubAllGlobals();
    const last = api.calls.filter((c) => c.path === `${IG_PAGE_ID}/subscribed_apps`).at(-1)!;
    expect(last.method).toBe("POST");
    expect(last.query.get("subscribed_fields")!.split(",")).toEqual(["feed", "messages", "messaging_postbacks", "message_echoes", "message_reads"]);
    expect((await runAsUser(MEMBER, () => social.accounts(team))).map((a) => a.platform).sort()).toEqual(["facebook", "messenger"]);
  });
});
