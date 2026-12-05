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
import { IMAGE_MESSAGE, MS_PAGE_ID, PAGE_INBOX_ECHO, PSID, READ, TEXT_MESSAGE, messagingBody, ourEcho } from "./fixtures/messenger";

/**
 * Phase 2 end to end on a real Postgres (TEST_DATABASE_URL, a throwaway
 * database): a Page connected for comments and Messenger, DMs filed from the
 * webhook and deduplicated on mid, echoes matched to who sent them, the
 * 24 h / 7 d window enforced before anything is queued, read receipts, and
 * one private reply per comment opening the commenter's Messenger thread.
 * The Graph API is faked; nothing leaves the machine.
 */
const url = process.env.TEST_DATABASE_URL;
const adminUrl = process.env.TEST_ADMIN_DATABASE_URL ?? url;

const MEMBER = { id: "e1000000-0000-4000-8000-000000000001", email: "member@example.test" };
const MODERATOR = { id: "e1000000-0000-4000-8000-000000000002", email: "mod@example.test" };
const PEOPLE = [MEMBER, MODERATOR];
const GROUP = "e2000000-0000-4000-8000-000000000001";
const TOKEN = "EAAB-page-token-for-tests";
const COMMENTER_PSID = "7100000000000009";
const KEY = `${MS_PAGE_ID}:${PSID}`;

/** A fake Graph API: records calls, answers by "METHOD path". */
function graph() {
  const calls: { method: string; path: string; query: URLSearchParams; body: any }[] = [];
  let n = 0;
  /** Called with each Send API body before it answers (to deliver an echo first). */
  const hooks = { beforeSend: null as null | ((body: any, mid: string) => Promise<void>) };
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    const path = u.pathname.replace(/^\/v\d+\.\d+\//, "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, query: u.searchParams, body });
    let json: unknown = { data: [] };
    if (method === "GET" && path === PSID) json = { first_name: "Lan", last_name: "Pham" };
    else if (method === "POST" && path === `${MS_PAGE_ID}/messages`) {
      const mid = `m_sent-${++n}`;
      if (hooks.beforeSend) await hooks.beforeSend(body, mid);
      json = { recipient_id: body.recipient.id ?? COMMENTER_PSID, message_id: mid };
    } else if (method === "POST") json = { success: true };
    return new Response(JSON.stringify(json), { status: 200 });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls, hooks };
}

describe.skipIf(!url)("Messenger in a team inbox (Postgres)", () => {
  let pg: PostgresService;
  let admin: Pool;
  let team: string;
  let social: SocialService;
  let events: SocialEventsService;
  let api: ReturnType<typeof graph>;
  const dmThread = () => socialThreadId(team, "messenger", KEY);

  const asTeam = <T>(fn: () => Promise<T>) => runAsTeam(team, null, fn);
  const count = (sql: string, params: unknown[] = []) => asTeam(async () => Number((await pg.query(sql, params)).rows[0].n));
  const setLastInbound = (hoursAgo: number) =>
    admin.query("UPDATE social_threads SET last_inbound_at = NOW() - make_interval(secs => $2) WHERE id = $1", [dmThread(), hoursAgo * 3600]);

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    process.env.MISSIVE_DATA_KEY ??= "test-key-0123456789abcdef0123456789abcdef";
    for (const m of ["log", "warn", "error"] as const) vi.spyOn(Logger.prototype, m).mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    pg = new PostgresService();
    await pg.onModuleInit();
    admin = new Pool({ connectionString: adminUrl, max: 2 });

    await cleanUp();
    await admin.query("INSERT INTO domains (name) VALUES ('messenger-test.example') ON CONFLICT DO NOTHING");
    for (const p of PEOPLE) await admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [p.id, `${p.id}@example.test`]);
    await admin.query("INSERT INTO mail_groups (id, address, address_bidx, domain, name) VALUES ($1, 'dms@messenger-test.example', 'messenger-test-bidx', 'messenger-test.example', 'DMs')", [GROUP]);
    await admin.query("INSERT INTO mail_group_members (group_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'moderator')", [GROUP, MEMBER.id, MODERATOR.id]);
    team = (await pg.systemQuery("SELECT create_team_inbox($1, 'DMs') AS id", [GROUP])).rows[0].id;

    const storage = new StorageService(pg);
    const store = new SocialStore(pg, storage);
    social = new SocialService(store, new SocialOutbox(pg), new ConnectorStore(pg), storage, new TeamsService(pg), new EventEmitter2());
    api = graph();
    social.register(new FacebookAdapter(api.fetchImpl));
    social.register(new MessengerAdapter(api.fetchImpl));
    social.fetchMedia = vi.fn(async (input: string | URL | Request) =>
      String(input).endsWith(".pdf")
        ? new Response(Buffer.from("%PDF-1.4 receipt"), { headers: { "content-type": "application/pdf" } })
        : new Response(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), { headers: { "content-type": "image/jpeg" } }),
    ) as unknown as typeof fetch;
    events = new SocialEventsService(pg, store, social);
  });

  /** Removes what an earlier run left: every row the test team or people own, then them. */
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
    await admin.query("DELETE FROM social_accounts WHERE external_id = $1", [MS_PAGE_ID]);
    await admin.query("DELETE FROM users WHERE id IN (SELECT id FROM team_inboxes WHERE group_id = $1)", [GROUP]);
    await admin.query("DELETE FROM mail_groups WHERE id = $1", [GROUP]);
    await admin.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [PEOPLE.map((p) => p.id)]);
  }

  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    if (admin) await cleanUp().catch(() => undefined);
    await pg?.pool.end();
    await admin?.end();
  });

  it("connects a Page for comments and Messenger with one token and one webhook subscription", async () => {
    vi.stubGlobal("fetch", api.fetchImpl);
    const page = { id: MS_PAGE_ID, name: "Bugmole", accessToken: TOKEN, tasks: ["MODERATE", "MESSAGING"] };
    await asTeam(() => social.connectFacebookPage(page));
    vi.unstubAllGlobals();
    const sub = api.calls.find((c) => c.path === `${MS_PAGE_ID}/subscribed_apps`)!;
    expect(sub.query.get("subscribed_fields")!.split(",")).toEqual(["feed", "messages", "messaging_postbacks", "message_echoes", "message_reads"]);
    expect(sub.query.toString()).not.toContain(TOKEN);
    const accounts = await runAsUser(MEMBER, () => social.accounts(team));
    expect(accounts.map((a) => a.platform).sort()).toEqual(["facebook", "messenger"]);
    expect(new Set(accounts.map((a) => a.externalId))).toEqual(new Set([MS_PAGE_ID]));
    // Both share the Page's one connector.
    expect(await count("SELECT count(DISTINCT connector_id) AS n FROM social_accounts WHERE external_id = $1", [MS_PAGE_ID])).toBe(1);
  });

  it("files a person's messages into one DM thread, with their name and media copied", async () => {
    const result = await events.handleMeta(messagingBody(TEXT_MESSAGE, IMAGE_MESSAGE), "evt-m1");
    expect(result).toMatchObject({ routed: 1 });
    const detail = await runAsUser(MEMBER, () => social.thread(team, dmThread()));
    expect(detail.thread).toMatchObject({ kind: "dm", platform: "messenger", authorName: "Lan Pham", authorExternalId: PSID, lastInboundAt: new Date(IMAGE_MESSAGE.timestamp).toISOString() });
    expect(detail.actions).toEqual(["dm"]);
    expect(detail.messages.map((m) => [m.providerMessageId, m.direction, m.channel])).toEqual([
      ["m_text-0001", "inbound", "social"],
      ["m_image-0002", "inbound", "social"],
    ]);
    // The name was looked up once for the burst.
    expect(api.calls.filter((c) => c.path === PSID)).toHaveLength(1);
    const imageId = await asTeam(async () => socialMissiveId(team, "messenger", "m_image-0002"));
    expect(await count("SELECT count(*) AS n FROM attachments WHERE missive_id = $1", [imageId])).toBe(2);
    const inbox = await runAsUser(MEMBER, () => social.inbox(team));
    const dms = inbox.accounts.find((a) => a.platform === "messenger")!;
    expect(dms.posts).toMatchObject([{ postId: null, postExcerpt: "Direct messages", threads: [{ id: dmThread(), author: "Lan Pham", unread: 2 }] }]);
  });

  it("dedupes on mid: a redelivery and the same message in another delivery file once", async () => {
    expect(await events.handleMeta(messagingBody(TEXT_MESSAGE, IMAGE_MESSAGE), "evt-m2")).toMatchObject({ routed: 0, duplicates: 1 });
    // Same mid, different delivery (another batch): still one message.
    expect(await events.handleMeta(messagingBody(TEXT_MESSAGE), "evt-m3")).toMatchObject({ routed: 1 });
    expect(await count("SELECT count(*) AS n FROM missives WHERE thread_id = $1", [dmThread()])).toBe(2);
  });

  it("files an echo from the Page inbox as outbound with no sender in the team", async () => {
    await events.handleMeta(messagingBody(PAGE_INBOX_ECHO), "evt-m4");
    const detail = await runAsUser(MEMBER, () => social.thread(team, dmThread()));
    const echo = detail.messages.find((m) => m.providerMessageId === "m_echo-inbox-0004");
    expect(echo).toMatchObject({ direction: "outbound", sentBy: null, body: "Yes! Restocked this morning." });
  });

  it("sends a DM within 24 h as a standard reply and matches its echo by mid, keeping who sent it", async () => {
    await setLastInbound(2);
    const sent = await runAsUser(MEMBER, () => social.act(team, dmThread(), { kind: "dm", text: "It ships tomorrow.", clientKey: "dm-compose-0001" }));
    expect(sent).toMatchObject({ state: "sent", createdBy: MEMBER.id });
    const call = api.calls.filter((c) => c.path === `${MS_PAGE_ID}/messages`).at(-1)!;
    expect(call.body).toMatchObject({ recipient: { id: PSID }, messaging_type: "RESPONSE", message: { text: "It ships tomorrow.", metadata: sent.id } });
    await events.handleMeta(messagingBody(ourEcho(sent.platformId!, "It ships tomorrow.", sent.id)), "evt-m5");
    const detail = await runAsUser(MEMBER, () => social.thread(team, dmThread()));
    const mine = detail.messages.filter((m) => m.providerMessageId === sent.platformId);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ direction: "outbound", sentBy: MEMBER.id });
  });

  it("keeps who sent it when the echo arrives before the Send API answers", async () => {
    api.hooks.beforeSend = async (body, mid) => {
      await events.handleMeta(messagingBody(ourEcho(mid, body.message.text, body.message.metadata)), `evt-early-${mid}`);
    };
    const sent = await runAsUser(MODERATOR, () => social.act(team, dmThread(), { kind: "dm", text: "Tracking number coming.", clientKey: "dm-compose-0002" }));
    api.hooks.beforeSend = null;
    const detail = await runAsUser(MEMBER, () => social.thread(team, dmThread()));
    expect(detail.messages.filter((m) => m.providerMessageId === sent.platformId)).toMatchObject([{ sentBy: MODERATOR.id }]);
  });

  it("past 24 h, needs a human agent reply and sends it tagged", async () => {
    await setLastInbound(30);
    const queued = await count("SELECT count(*) AS n FROM social_outbox");
    await expect(runAsUser(MEMBER, () => social.act(team, dmThread(), { kind: "dm", text: "Untagged", clientKey: "dm-compose-0003" }))).rejects.toMatchObject({ status: 422 });
    expect(await count("SELECT count(*) AS n FROM social_outbox")).toBe(queued);
    const sent = await runAsUser(MEMBER, () => social.act(team, dmThread(), { kind: "dm", text: "Following up", tag: "HUMAN_AGENT", clientKey: "dm-compose-0004" }));
    expect(sent.state).toBe("sent");
    expect(api.calls.filter((c) => c.path === `${MS_PAGE_ID}/messages`).at(-1)!.body).toMatchObject({ messaging_type: "MESSAGE_TAG", tag: "HUMAN_AGENT" });
  });

  it("after 7 days, refuses and queues nothing", async () => {
    await setLastInbound(24 * 8);
    const queued = await count("SELECT count(*) AS n FROM social_outbox");
    const sends = api.calls.length;
    await expect(runAsUser(MEMBER, () => social.act(team, dmThread(), { kind: "dm", text: "Hello?", tag: "HUMAN_AGENT", clientKey: "dm-compose-0005" }))).rejects.toThrow(/7-day reply window is closed/);
    expect(await count("SELECT count(*) AS n FROM social_outbox")).toBe(queued);
    expect(api.calls.length).toBe(sends);
  });

  it("records a read receipt on the thread", async () => {
    await events.handleMeta(messagingBody(READ), "evt-m6");
    const detail = await runAsUser(MEMBER, () => social.thread(team, dmThread()));
    expect(detail.thread.peerReadAt).toBe(new Date(READ.read.watermark).toISOString());
  });

  describe("private replies", () => {
    const comment = (id: string, hoursAgo: number) => ({
      field: "feed",
      value: {
        item: "comment",
        verb: "add",
        post_id: `${MS_PAGE_ID}_5550001`,
        comment_id: id,
        parent_id: `${MS_PAGE_ID}_5550001`,
        from: { id: "6009", name: "Hoa Le" },
        message: "How much is shipping?",
        created_time: Math.floor(Date.now() / 1000) - hoursAgo * 3600,
        post: { permalink_url: "https://www.facebook.com/bugmole/posts/5550001" },
      },
    });
    const feed = (...changes: unknown[]) => ({ object: "page", entry: [{ id: MS_PAGE_ID, time: 1, changes }] });
    const commentThread = (id: string) => socialThreadId(team, "facebook", id);

    it("offers a private reply on a comment thread when the Page has Messenger", async () => {
      await events.handleMeta(feed(comment("5550001_1", 2)), "evt-c1");
      const detail = await runAsUser(MEMBER, () => social.thread(team, commentThread("5550001_1")));
      expect(detail.actions).toContain("private_reply");
      expect(detail.thread.privateReplyAt).toBeNull();
      expect(detail.thread.kind).toBe("comment");
    });

    it("sends one to the comment, opens the commenter's DM thread, and refuses a second", async () => {
      const sent = await runAsUser(MEMBER, () => social.act(team, commentThread("5550001_1"), { kind: "private_reply", text: "Free over 500k, details here." }));
      expect(sent).toMatchObject({ state: "sent", createdBy: MEMBER.id });
      expect(api.calls.filter((c) => c.path === `${MS_PAGE_ID}/messages`).at(-1)!.body).toMatchObject({ recipient: { comment_id: "5550001_1" }, message: { text: "Free over 500k, details here." } });
      const thread = await runAsUser(MEMBER, () => social.thread(team, commentThread("5550001_1")));
      expect(thread.thread.privateReplyAt).not.toBeNull();
      const dm = await runAsUser(MEMBER, () => social.thread(team, socialThreadId(team, "messenger", `${MS_PAGE_ID}:${COMMENTER_PSID}`)));
      expect(dm.thread).toMatchObject({ kind: "dm", authorExternalId: COMMENTER_PSID, authorName: "Hoa Le", lastInboundAt: null });
      expect(dm.messages).toMatchObject([{ direction: "outbound", body: "Free over 500k, details here.", sentBy: MEMBER.id }]);
      // They haven't written back: no DM can follow until they do.
      await expect(runAsUser(MEMBER, () => social.act(team, dm.thread.id, { kind: "dm", text: "Also..." }))).rejects.toThrow(/haven't written/);

      const sends = api.calls.length;
      await expect(runAsUser(MODERATOR, () => social.act(team, commentThread("5550001_1"), { kind: "private_reply", text: "Again" }))).rejects.toThrow(/already sent/);
      expect(api.calls.length).toBe(sends);
    });

    it("refuses one more than 7 days after the comment", async () => {
      await events.handleMeta(feed(comment("5550001_2", 24 * 8)), "evt-c2");
      await expect(runAsUser(MEMBER, () => social.act(team, commentThread("5550001_2"), { kind: "private_reply", text: "Late" }))).rejects.toThrow(/within 7 days/);
    });

    it("hides private replies when the Page isn't connected for Messenger", async () => {
      await admin.query("UPDATE social_accounts SET status = 'disabled' WHERE platform = 'messenger' AND external_id = $1", [MS_PAGE_ID]);
      const detail = await runAsUser(MEMBER, () => social.thread(team, commentThread("5550001_2")));
      expect(detail.actions).not.toContain("private_reply");
      await expect(runAsUser(MEMBER, () => social.act(team, commentThread("5550001_2"), { kind: "private_reply", text: "x" }))).rejects.toThrow(/can't do that/);
      await admin.query("UPDATE social_accounts SET status = 'active' WHERE platform = 'messenger' AND external_id = $1", [MS_PAGE_ID]);
    });
  });
});
