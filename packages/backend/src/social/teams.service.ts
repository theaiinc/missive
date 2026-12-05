import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { PostgresService } from "../storage/postgres.service";
import { openIdentity } from "../identity-crypto";
import { requireUser, runAsTeam, type RequestUser } from "../request-context";

/**
 * Team inboxes (migration 039): one shared inbox per Missive group, owned by
 * a team principal. Who may do what follows the person's group role:
 * every member reads and replies; owners and moderators also hide, delete,
 * connect and disconnect accounts; only a group owner creates a team inbox.
 *
 * Membership is looked up here (systemQuery, the group tables have no
 * per-user RLS for this), then everything runs as runAsTeam, where Postgres
 * checks membership again (missive_team_member) for every team row.
 */

export type GroupRole = "owner" | "moderator" | "member";
export type TeamInbox = { id: string; name: string; groupId: string; groupName: string; role: GroupRole };
export type TeamMember = { id: string; email: string; name: string | null; role: GroupRole };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const canModerate = (role: GroupRole) => role === "owner" || role === "moderator";

@Injectable()
export class TeamsService {
  constructor(private readonly pg: PostgresService) {}

  /** The team inboxes the signed-in person belongs to, with their role. */
  async mine(): Promise<TeamInbox[]> {
    const user = requireUser();
    const { rows } = await this.pg.systemQuery(
      `SELECT t.id, t.name, t.group_id, g.name AS group_name, g.address, m.role
         FROM team_inboxes t
         JOIN mail_groups g ON g.id = t.group_id
         JOIN mail_group_members m ON m.group_id = t.group_id AND m.user_id = $1
        ORDER BY t.created_at`,
      [user.id],
    );
    return Promise.all(
      rows.map(async (r: any) => ({
        id: r.id,
        name: r.name,
        groupId: r.group_id,
        // Group names are plain (groups.service.ts); the address is sealed like users'.
        groupName: r.group_name || (await openIdentity("mail_groups.address", r.address)) || r.name,
        role: r.role,
      })),
    );
  }

  /** The person's role in the team's group, or null when they aren't in it. */
  async roleIn(teamId: string, userId: string): Promise<GroupRole | null> {
    if (!UUID.test(teamId)) return null;
    const { rows } = await this.pg.systemQuery(
      `SELECT m.role FROM team_inboxes t JOIN mail_group_members m ON m.group_id = t.group_id AND m.user_id = $2 WHERE t.id = $1`,
      [teamId, userId],
    );
    return rows[0]?.role ?? null;
  }

  /** Groups the person owns that have no team inbox yet (where they could make one). */
  async groupsWithoutInbox(): Promise<{ id: string; name: string }[]> {
    const user = requireUser();
    const { rows } = await this.pg.systemQuery(
      `SELECT g.id, g.name, g.address FROM mail_groups g
         JOIN mail_group_members m ON m.group_id = g.id AND m.user_id = $1 AND m.role = 'owner'
        WHERE NOT EXISTS (SELECT 1 FROM team_inboxes t WHERE t.group_id = g.id)`,
      [user.id],
    );
    return Promise.all(rows.map(async (r: any) => ({ id: r.id, name: r.name || (await openIdentity("mail_groups.address", r.address)) || r.id })));
  }

  /** Makes the shared inbox for a group the person owns. */
  async create(groupId: string, name: string): Promise<TeamInbox> {
    const user = requireUser();
    const label = name?.trim().slice(0, 80);
    if (!UUID.test(groupId ?? "") || !label) throw new BadRequestException("A group and a name are required");
    const { rows: role } = await this.pg.systemQuery(`SELECT role FROM mail_group_members WHERE group_id = $1 AND user_id = $2`, [groupId, user.id]);
    if (role[0]?.role !== "owner") throw new ForbiddenException("Only the group's owner can make its team inbox");
    const { rows: existing } = await this.pg.systemQuery(`SELECT id FROM team_inboxes WHERE group_id = $1`, [groupId]);
    if (existing[0]) throw new BadRequestException("That group already has a team inbox");
    const { rows } = await this.pg.systemQuery(`SELECT create_team_inbox($1, $2) AS id`, [groupId, label]);
    const team = (await this.mine()).find((t) => t.id === rows[0].id);
    if (!team) throw new Error("The team inbox wasn't created");
    return team;
  }

  async members(teamId: string): Promise<TeamMember[]> {
    const { rows } = await this.pg.systemQuery(
      `SELECT u.id, u.email, u.name, m.role FROM team_inboxes t
         JOIN mail_group_members m ON m.group_id = t.group_id
         JOIN users u ON u.id = m.user_id
        WHERE t.id = $1 AND u.kind = 'person'`,
      [teamId],
    );
    return Promise.all(
      rows.map(async (r: any) => ({
        id: r.id,
        email: (await openIdentity("users.email", r.email)) ?? "",
        name: await openIdentity("users.name", r.name),
        role: r.role,
      })),
    );
  }

  /** Every team inbox (the scheduler's pollers and outbox run for each). */
  async allTeamIds(): Promise<string[]> {
    const { rows } = await this.pg.systemQuery(`SELECT id FROM team_inboxes ORDER BY created_at`);
    return rows.map((r: any) => r.id);
  }

  /**
   * Runs `fn` for the team as the signed-in person, after checking they're in
   * its group (and, with `moderate`, an owner or moderator there).
   */
  async asMember<T>(teamId: string, fn: (ctx: { user: RequestUser; role: GroupRole }) => Promise<T>, opts: { moderate?: boolean } = {}): Promise<T> {
    const user = requireUser();
    const role = await this.roleIn(teamId, user.id);
    if (!role) throw new NotFoundException("No such team inbox");
    if (opts.moderate && !canModerate(role)) throw new ForbiddenException("Only the group's owners and moderators can do that");
    return runAsTeam(teamId, user, () => fn({ user, role }));
  }
}
