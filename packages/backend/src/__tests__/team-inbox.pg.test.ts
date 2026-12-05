import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Logger } from "@nestjs/common";
import { Pool } from "pg";
import { PostgresService } from "../storage/postgres.service";
import { runAsTeam, runAsUser } from "../request-context";
import { SocialEventsService } from "../social/social-events";
import { SocialStore } from "../social/social-store";
import { StorageService } from "../storage/storage.service";

/**
 * Shared team inboxes on a real Postgres (migration 039), when
 * TEST_DATABASE_URL is set: row-level security lets a group's members see
 * the team's rows, and nobody else. It must be a throwaway database.
 */
const url = process.env.TEST_DATABASE_URL;
const adminUrl = process.env.TEST_ADMIN_DATABASE_URL ?? url;

const MEMBER = { id: "c1000000-0000-4000-8000-000000000001", email: "" };
const OUTSIDER = { id: "c1000000-0000-4000-8000-000000000002", email: "" };
const OTHER_MEMBER = { id: "c1000000-0000-4000-8000-000000000003", email: "" };
const PEOPLE = [MEMBER, OUTSIDER, OTHER_MEMBER];
const GROUP = "c2000000-0000-4000-8000-000000000001";
const OTHER_GROUP = "c2000000-0000-4000-8000-000000000002";
const PAGE_ID = "990000000000001";

describe.skipIf(!url)("team inbox row-level security on Postgres", () => {
  let pg: PostgresService;
  let admin: Pool;
  let team: string;
  let otherTeam: string;

  const threadIds = async () => (await pg.query("SELECT id FROM threads WHERE id LIKE 'team-test-%' ORDER BY id")).rows.map((r) => r.id);
  const insertThread = (id: string) =>
    pg.query("INSERT INTO threads (id, provider, provider_thread_id) VALUES ($1, 'facebook', $1) RETURNING owner_id", [id]);

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    process.env.MISSIVE_DATA_KEY ??= "test-key-0123456789abcdef0123456789abcdef";
    for (const m of ["log", "warn", "error"] as const) vi.spyOn(Logger.prototype, m).mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    pg = new PostgresService();
    await pg.onModuleInit();
    admin = new Pool({ connectionString: adminUrl, max: 2 });

    await admin.query("DELETE FROM threads WHERE id LIKE 'team-test-%'");
    await admin.query("DELETE FROM social_accounts WHERE external_id = $1", [PAGE_ID]);
    await admin.query("DELETE FROM users WHERE id IN (SELECT id FROM team_inboxes WHERE group_id = ANY($1::uuid[]))", [[GROUP, OTHER_GROUP]]);
    await admin.query("DELETE FROM mail_groups WHERE id = ANY($1::uuid[])", [[GROUP, OTHER_GROUP]]);
    await admin.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [PEOPLE.map((p) => p.id)]);
    await admin.query("INSERT INTO domains (name) VALUES ('team-test.example') ON CONFLICT DO NOTHING");
    for (const p of PEOPLE) await admin.query("INSERT INTO users (id, email) VALUES ($1, $2)", [p.id, `${p.id}@example.test`]);
    for (const [g, n] of [[GROUP, 1], [OTHER_GROUP, 2]] as const) {
      await admin.query(
        "INSERT INTO mail_groups (id, address, address_bidx, domain, name) VALUES ($1, $2, $3, 'team-test.example', 'Group')",
        [g, `group${n}@team-test.example`, `team-test-bidx-${n}`],
      );
    }
    await admin.query("INSERT INTO mail_group_members (group_id, user_id, role) VALUES ($1, $2, 'member'), ($3, $4, 'owner')", [GROUP, MEMBER.id, OTHER_GROUP, OTHER_MEMBER.id]);
    team = (await pg.systemQuery("SELECT create_team_inbox($1, 'Social') AS id", [GROUP])).rows[0].id;
    otherTeam = (await pg.systemQuery("SELECT create_team_inbox($1, 'Other social') AS id", [OTHER_GROUP])).rows[0].id;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await pg?.pool.end();
    await admin?.end();
  });

  it("creates the team as an owner principal that isn't a person", async () => {
    const { rows } = await admin.query("SELECT kind FROM users WHERE id = $1", [team]);
    expect(rows).toEqual([{ kind: "team" }]);
  });

  it("files a member's writes in team context under the team", async () => {
    const { rows } = await runAsTeam(team, MEMBER, () => insertThread("team-test-1"));
    expect(rows[0].owner_id).toBe(team);
    await runAsTeam(otherTeam, OTHER_MEMBER, () => insertThread("team-test-2"));
    await runAsUser(MEMBER, () => insertThread("team-test-own"));
  });

  it("shows the team's rows to a member acting for the team", async () => {
    expect(await runAsTeam(team, MEMBER, threadIds)).toEqual(["team-test-1", "team-test-own"]);
  });

  it("keeps the team's rows out of a member's personal queries", async () => {
    expect(await runAsUser(MEMBER, threadIds)).toEqual(["team-test-own"]);
  });

  it("shows nothing of the team to a non-member, even one claiming the team", async () => {
    expect(await runAsUser(OUTSIDER, threadIds)).toEqual([]);
    expect(await runAsTeam(team, OUTSIDER, threadIds)).toEqual([]);
    await expect(runAsTeam(team, OUTSIDER, () => insertThread("team-test-sneaky"))).rejects.toThrow(/row-level security/);
  });

  it("shows a member of another team only that team's rows", async () => {
    expect(await runAsTeam(team, OTHER_MEMBER, threadIds)).toEqual([]);
    expect(await runAsTeam(otherTeam, OTHER_MEMBER, threadIds)).toEqual(["team-test-2"]);
    expect(await runAsTeam(otherTeam, MEMBER, threadIds)).toEqual(["team-test-own"]);
  });

  it("lets a member write team rows only for their own team", async () => {
    await expect(
      runAsTeam(team, MEMBER, () => pg.query("INSERT INTO threads (id, provider, provider_thread_id, owner_id) VALUES ('team-test-x', 'facebook', 'x', $1)", [otherTeam])),
    ).rejects.toThrow(/row-level security/);
  });

  it("covers the team-state tables too", async () => {
    await runAsTeam(team, MEMBER, () =>
      pg.query("INSERT INTO thread_notes (thread_id, author_id, body_sealed) VALUES ('team-test-1', $1, 'mv1.x')", [MEMBER.id]),
    );
    const count = async () => Number((await pg.query("SELECT count(*) FROM thread_notes WHERE thread_id = 'team-test-1'")).rows[0].count);
    expect(await runAsTeam(team, MEMBER, count)).toBe(1);
    expect(await runAsTeam(team, OUTSIDER, count)).toBe(0);
    expect(await runAsTeam(otherTeam, OTHER_MEMBER, count)).toBe(0);
  });

  it("routes a Meta event to its team by entry id, once", async () => {
    await runAsTeam(team, MEMBER, () => pg.query("INSERT INTO social_accounts (platform, external_id) VALUES ('facebook', $1)", [PAGE_ID]));
    // Routing and dedupe only: the filing itself is stubbed (social-facebook.pg.test.ts covers it).
    const events = new SocialEventsService(pg, new SocialStore(pg, new StorageService(pg)), { ingestMeta: async () => 0 } as never);
    const body = { object: "page", entry: [{ id: PAGE_ID, time: 1, changes: [{ field: "feed" }] }, { id: "123", time: 1, changes: [] }] };
    expect(await events.handleMeta(body, "evt-1")).toEqual({ entries: 2, routed: 1, duplicates: 0, unrouted: 1 });
    expect(await events.handleMeta(body, "evt-2")).toEqual({ entries: 2, routed: 0, duplicates: 1, unrouted: 1 });
    const seen = async () => Number((await pg.query("SELECT count(*) FROM social_events_seen")).rows[0].count);
    expect(await runAsTeam(team, MEMBER, seen)).toBe(1);
    expect(await runAsTeam(team, OUTSIDER, seen)).toBe(0);
  });
});
