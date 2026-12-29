import { BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Injectable, NotFoundException, Param, Patch, Post, Put } from "@nestjs/common";
import { requireSessionUser, requireUser } from "./request-context";
import { PostgresService } from "./storage/postgres.service";
import { UsersService, type AdminScope } from "./users.service";
import { GROUP_ROLES, GroupsService, type GroupRole } from "./groups.service";
import { localPartProblem } from "./mailbox-claim";
import { extraSites, mainSite, type Site } from "./auth/sites";

export type Organization = { clientId: string; tenantId: string | null; host: string; appUrl: string; name: string };

/**
 * Admin rights come from Aegis (scope "admin" at sign-in): an ADMIN of their
 * tenant, a manager of other tenants, or a platform admin. Each admin sees
 * and manages only the organizations (tenants) they administer.
 */
@Injectable()
export class AdminAccess {
  constructor(
    private readonly pg: PostgresService,
    private readonly users: UsersService,
  ) {}

  /**
   * The signed-in admin and what they may administer; 403 for anyone else.
   * With `token`, an "admin" API token (the admin command line and MCP server)
   * counts as its owner too; their admin rights are still read from the
   * database each time, so a token stops working when they stop being an admin.
   */
  async require(opts: { token?: boolean } = {}): Promise<{ id: string; scope: AdminScope }> {
    const signedIn = requireUser();
    const user = opts.token && signedIn.via === "token" && signedIn.tokenScope === "admin" ? signedIn : requireSessionUser();
    const scope = await this.users.adminScope(user.id);
    if (!scope) throw new ForbiddenException("Admins only");
    return { id: user.id, scope };
  }

  /**
   * Organizations are the sites Missive is served at, each signing in through
   * its own Aegis client and so one tenant. MISSIVE_ORG_NAMES names them
   * ("missive=The AI Inc,bugmole-mail=Bugmole"); otherwise the host is used.
   */
  async organizations(env: NodeJS.ProcessEnv = process.env): Promise<Organization[]> {
    const tenants = await this.users.clientTenants();
    const names = Object.fromEntries(
      (env.MISSIVE_ORG_NAMES ?? "").split(",").map((pair) => pair.split("=").map((s) => s.trim())).filter(([k, v]) => k && v),
    );
    return [mainSite(env), ...extraSites(env)].map((site: Site) => ({
      clientId: site.clientId,
      tenantId: tenants[site.clientId] ?? null,
      host: site.host,
      appUrl: site.appUrl,
      name: names[site.clientId] ?? site.host,
    }));
  }

  /** The organization a domain belongs to: the site served under it, else the main one. */
  orgForDomain(domain: string, orgs: Organization[]): Organization {
    return orgs.find((o) => o.host === domain || o.host.endsWith(`.${domain}`)) ?? orgs[0]!;
  }

  /** A tenant this admin administers (platform admins administer all). */
  covers(scope: AdminScope, tenantId: string | null): boolean {
    return scope.platform || (!!tenantId && scope.tenants.includes(tenantId));
  }

  /** Whether this admin may manage addresses at `domain`. */
  async coversDomain(scope: AdminScope, domain: string): Promise<boolean> {
    return this.covers(scope, this.orgForDomain(domain, await this.organizations()).tenantId);
  }
}

/** A domain name as hosted here: lowercase labels, a dot, a top-level domain. */
export const DOMAIN = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const text = (value: unknown, max = 200) => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined);

/**
 * The admin console's API (like Zoho Mail's admin console): organizations and
 * their domains, people's accounts and mailboxes, and email groups, limited to
 * the tenants the admin administers in Aegis.
 */
@Controller("api/v1/admin")
export class AdminController {
  constructor(
    private readonly pg: PostgresService,
    private readonly users: UsersService,
    private readonly groups: GroupsService,
    private readonly access: AdminAccess,
  ) {}

  @Get("overview")
  async overview() {
    const { scope } = await this.access.require();
    const orgs = (await this.access.organizations()).filter((o) => this.access.covers(scope, o.tenantId));
    const all = await this.access.organizations();
    const { rows } = await this.pg.systemQuery(`SELECT name FROM domains ORDER BY name`);
    const domains = rows
      .map((r: any) => ({ name: r.name as string, org: this.access.orgForDomain(r.name, all).clientId }))
      .filter((d) => orgs.some((o) => o.clientId === d.org));
    const people = (await this.users.directory()).filter((u) => scope.platform || (u.tenant && scope.tenants.includes(u.tenant)));
    const groups = await Promise.all(
      (await this.groups.list())
        .map((g) => ({ ...g, org: this.access.orgForDomain(g.domain, all).clientId }))
        .filter((g) => orgs.some((o) => o.clientId === g.org))
        .map(async (g) => ({ ...g, members: await this.groups.members(g.id) })),
    );
    return {
      scope: { platform: scope.platform },
      organizations: orgs.map((o) => ({ ...o, domains: domains.filter((d) => d.org === o.clientId).map((d) => d.name) })),
      domains,
      users: people,
      groups,
    };
  }

  /** Hosted domains in the organizations this admin administers, with the organization each belongs to. */
  @Get("domains")
  async listDomains() {
    const { scope } = await this.access.require({ token: true });
    const orgs = await this.access.organizations();
    const { rows } = await this.pg.systemQuery(`SELECT name, created_at FROM domains ORDER BY name`);
    return rows
      .map((r: any) => ({ name: r.name as string, org: this.access.orgForDomain(r.name, orgs), createdAt: new Date(r.created_at).toISOString() }))
      .filter((d) => this.access.covers(scope, d.org.tenantId))
      .map((d) => ({ name: d.name, organization: d.org.clientId, organizationName: d.org.name, createdAt: d.createdAt }));
  }

  /**
   * Hosts a new domain, so mailboxes and groups can be made at it (until now
   * only a migration did, e.g. 044_loftcheck_domain.sql). Platform admins only:
   * a domain decides whose mail the server accepts. Mail reaches it only once
   * Cloudflare Email Routing sends the domain's addresses to the missive Worker.
   */
  @Post("domains")
  async addDomain(@Body() body: Record<string, unknown>) {
    const { scope } = await this.access.require({ token: true });
    if (!scope.platform) throw new ForbiddenException("Only platform admins can host a new domain");
    const name = (text(body.name, 253) ?? "").toLowerCase().replace(/\.$/, "");
    if (!DOMAIN.test(name)) throw new BadRequestException("Give a domain name, like loftcheck.com");
    const { rowCount } = await this.pg.systemQuery(`INSERT INTO domains (name) VALUES ($1) ON CONFLICT (name) DO NOTHING`, [name]);
    if (!rowCount) throw new ConflictException(`${name} is already hosted here`);
    const org = this.access.orgForDomain(name, await this.access.organizations());
    return {
      name,
      organization: org.clientId,
      organizationName: org.name,
      next: "Send this domain's addresses to the missive Worker with Cloudflare Email Routing, and turn on Email Sending for it.",
    };
  }

  /** Groups in the organizations this admin administers, with their members. */
  @Get("groups")
  async listGroups() {
    const { scope } = await this.access.require({ token: true });
    const orgs = (await this.access.organizations()).filter((o) => this.access.covers(scope, o.tenantId));
    const all = await this.access.organizations();
    return Promise.all(
      (await this.groups.list())
        .map((g) => ({ ...g, org: this.access.orgForDomain(g.domain, all).clientId }))
        .filter((g) => orgs.some((o) => o.clientId === g.org))
        .map(async (g) => ({ ...g, members: await this.groups.members(g.id) })),
    );
  }

  /** The group, by id or by address, if it's in an organization this admin administers. */
  private async groupFor(scope: AdminScope, idOrAddress: string) {
    const key = idOrAddress.trim().toLowerCase();
    const group = (await this.groups.list()).find((g) => (key.includes("@") ? g.address === key : g.id === idOrAddress));
    if (!group || !(await this.access.coversDomain(scope, group.domain))) throw new NotFoundException("No such group");
    return group;
  }

  @Post("groups")
  async createGroup(@Body() body: Record<string, unknown>) {
    const admin = await this.access.require({ token: true });
    const address = (text(body.address) ?? "").toLowerCase();
    const [localPart, domain, ...rest] = address.split("@");
    if (!localPart || !domain || rest.length) throw new BadRequestException("Give the full address, like hello@bugmole.com");
    if (localPartProblem(localPart) === "invalid") throw new BadRequestException("Use letters, numbers and . _ - only");
    if (!(await this.access.coversDomain(admin.scope, domain))) throw new ForbiddenException("You don't administer that domain's organization");
    const group = await this.groups.create(address, text(body.name, 80), admin.id);
    if (!group) throw new ConflictException("That address is already in use, or its domain isn't hosted here");
    return group;
  }

  @Patch("groups/:id")
  async renameGroup(@Param("id") id: string, @Body() body: Record<string, unknown>) {
    const { scope } = await this.access.require({ token: true });
    const group = await this.groupFor(scope, id);
    await this.groups.rename(group.id, text(body.name, 80));
    return { ok: true };
  }

  @Delete("groups/:id")
  async deleteGroup(@Param("id") id: string) {
    const { scope } = await this.access.require({ token: true });
    const group = await this.groupFor(scope, id);
    await this.groups.remove(group.id);
    return { ok: true };
  }

  /**
   * Adds a member, or changes their role (owner, moderator or member). Members
   * come from the admin's organizations; `:userId` may also be their sign-in
   * email or one of their mailbox addresses (they must have signed in once).
   */
  @Put("groups/:id/members/:userId")
  async setMember(@Param("id") id: string, @Param("userId") userId: string, @Body() body: Record<string, unknown>) {
    const { scope } = await this.access.require({ token: true });
    const role = body.role as GroupRole;
    if (!GROUP_ROLES.includes(role)) throw new BadRequestException("Role is owner, moderator or member");
    const group = await this.groupFor(scope, id);
    const person = await this.personFor(scope, userId);
    await this.groups.setMember(group.id, person.id, role);
    return { members: await this.groups.members(group.id) };
  }

  /** Someone in an organization this admin administers, by id, sign-in email, another login or mailbox address. */
  private async personFor(scope: AdminScope, userId: string) {
    const key = userId.trim().toLowerCase();
    const person = (await this.users.directory()).find((u) =>
      key.includes("@") ? [u.email, ...u.logins, ...u.mailboxes].some((a) => a.toLowerCase() === key) : UUID.test(userId) && u.id === userId,
    );
    if (!person || !(scope.platform || (person.tenant && scope.tenants.includes(person.tenant)))) throw new NotFoundException("No such user");
    return person;
  }

  /** Lets someone also sign in with another address of theirs (their Gmail), into this same account and mailbox. */
  @Post("users/:userId/logins")
  async linkLogin(@Param("userId") userId: string, @Body() body: Record<string, unknown>) {
    const { scope } = await this.access.require();
    await this.personFor(scope, userId);
    const email = (text(body.email) ?? "").toLowerCase();
    if (!/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(email)) throw new BadRequestException("Give an email address, like name@gmail.com");
    const problem = await this.users.linkLogin(userId, email);
    if (problem) throw new ConflictException(problem);
    return { logins: await this.users.loginsOf(userId) };
  }

  @Delete("users/:userId/logins/:email")
  async unlinkLogin(@Param("userId") userId: string, @Param("email") email: string) {
    const { scope } = await this.access.require();
    await this.personFor(scope, userId);
    if (!(await this.users.unlinkLogin(userId, email))) throw new NotFoundException();
    return { logins: await this.users.loginsOf(userId) };
  }

  @Delete("groups/:id/members/:userId")
  async removeMember(@Param("id") id: string, @Param("userId") userId: string) {
    const { scope } = await this.access.require({ token: true });
    const group = await this.groupFor(scope, id);
    // Anyone already in the group can be taken out, even if they've since left the admin's organizations.
    const members = await this.groups.members(group.id);
    const key = userId.trim().toLowerCase();
    const member = members.find((m) => (key.includes("@") ? [m.email, ...m.mailboxes].some((a) => a.toLowerCase() === key) : m.userId === userId));
    if (!member || !(await this.groups.removeMember(group.id, member.userId))) throw new NotFoundException("Not a member of that group");
    return { members: await this.groups.members(group.id) };
  }
}
