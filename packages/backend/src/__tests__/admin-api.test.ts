import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { AdminAccess, AdminController } from "../admin.controller";
import { AuthMiddleware, adminTokenAllowed } from "../auth/auth.middleware";
import { ApiTokenGrantController, adminCliCallback } from "../auth/api-token-grant";
import { ApiTokensService, generateApiToken, hashApiToken, type ApiTokenScope } from "../auth/api-tokens";
import { currentUser, runAsUser, type RequestUser } from "../request-context";
import type { AdminScope } from "../users.service";
import type { Group, GroupMember, GroupRole } from "../groups.service";

/*
 * The admin API the command line and MCP server use (packages/admin-cli):
 * hosted domains and groups, with an "admin" API token or a session, and the
 * same organization limits as the console.
 *
 * Two organizations: the main site (missive.theaiinc.com, tenant t-main, which
 * loftcheck.com falls under) and mail.bugmole.com (tenant t-bug: bugmole.com).
 */
const ENV = { APP_URL: "https://missive.theaiinc.com", AEGIS_CLIENT_ID: "missive", MISSIVE_SITES: "mail.bugmole.com=bugmole-mail" };
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const [k, v] of Object.entries(ENV)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  process.env.SESSION_SECRET = "x".repeat(40);
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) (v === undefined ? delete process.env[k] : (process.env[k] = v));
});

const PLATFORM: RequestUser = { id: "11111111-1111-4111-8111-111111111111", email: "steve@theaiinc.com", name: "Steve" };
const MAIN_ADMIN: RequestUser = { id: "22222222-2222-4222-8222-222222222222", email: "ann@theaiinc.com", name: "Ann" };
const BUG_ADMIN: RequestUser = { id: "33333333-3333-4333-8333-333333333333", email: "bo@bugmole.com", name: "Bo" };
const MEMBER: RequestUser = { id: "44444444-4444-4444-8444-444444444444", email: "kim@gmail.com", name: "Kim" };

const SCOPES: Record<string, AdminScope> = {
  [PLATFORM.id]: { platform: true, tenants: [] },
  [MAIN_ADMIN.id]: { platform: false, tenants: ["t-main"] },
  [BUG_ADMIN.id]: { platform: false, tenants: ["t-bug"] },
};
const TENANT: Record<string, string> = { [PLATFORM.id]: "t-main", [MAIN_ADMIN.id]: "t-main", [BUG_ADMIN.id]: "t-bug", [MEMBER.id]: "t-main" };
const MAILBOXES: Record<string, string[]> = { [MEMBER.id]: ["kim@loftcheck.com"] };

function world() {
  const domains = new Map<string, Date>([
    ["bugmole.com", new Date("2026-01-01")],
    ["loftcheck.com", new Date("2026-12-28")],
  ]);
  const groups: Group[] = [];
  const members: { groupId: string; userId: string; role: GroupRole }[] = [];
  const pg = {
    systemQuery: vi.fn(async (text: string, params: any[] = []) => {
      if (text.startsWith("SELECT name, created_at FROM domains")) {
        return { rows: [...domains].sort(([a], [b]) => a.localeCompare(b)).map(([name, created_at]) => ({ name, created_at })), rowCount: domains.size };
      }
      if (text.startsWith("SELECT name FROM domains")) return { rows: [...domains.keys()].map((name) => ({ name })) };
      if (text.startsWith("INSERT INTO domains")) {
        if (domains.has(params[0])) return { rows: [], rowCount: 0 };
        domains.set(params[0], new Date());
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`unexpected query: ${text}`);
    }),
  } as any;
  const people = [PLATFORM, MAIN_ADMIN, BUG_ADMIN, MEMBER];
  const users = {
    adminScope: vi.fn(async (id: string) => SCOPES[id] ?? null),
    clientTenants: vi.fn(async () => ({ missive: "t-main", "bugmole-mail": "t-bug" })),
    directory: vi.fn(async () =>
      people.map((u) => ({
        id: u.id, email: u.email, name: u.name, client: null, tenant: TENANT[u.id] ?? null, signedIn: true, lastLoginAt: null,
        mailboxes: MAILBOXES[u.id] ?? [], logins: u.id === MEMBER.id ? ["kim.work@example.com"] : [],
      })),
    ),
    byId: vi.fn(async (id: string) => people.find((u) => u.id === id) ?? null),
  } as any;
  const groupsService = {
    list: vi.fn(async () => [...groups]),
    create: vi.fn(async (address: string, name: string | undefined) => {
      const domain = address.split("@")[1]!;
      if (!domains.has(domain) || groups.some((g) => g.address === address)) return null;
      const g: Group = { id: `g-${groups.length + 1}`, address, domain, name, createdAt: new Date().toISOString() };
      groups.push(g);
      return g;
    }),
    rename: vi.fn(async () => true),
    remove: vi.fn(async (id: string) => {
      const i = groups.findIndex((g) => g.id === id);
      if (i >= 0) groups.splice(i, 1);
      return i >= 0;
    }),
    members: vi.fn(async (groupId: string): Promise<GroupMember[]> =>
      members
        .filter((m) => m.groupId === groupId)
        .map((m) => {
          const u = people.find((p) => p.id === m.userId)!;
          return { userId: u.id, email: u.email, name: u.name, role: m.role, mailboxes: MAILBOXES[u.id] ?? [] };
        }),
    ),
    setMember: vi.fn(async (groupId: string, userId: string, role: GroupRole) => {
      const hit = members.find((m) => m.groupId === groupId && m.userId === userId);
      if (hit) hit.role = role;
      else members.push({ groupId, userId, role });
    }),
    removeMember: vi.fn(async (groupId: string, userId: string) => {
      const i = members.findIndex((m) => m.groupId === groupId && m.userId === userId);
      if (i >= 0) members.splice(i, 1);
      return i >= 0;
    }),
  } as any;
  const access = new AdminAccess(pg, users);
  const controller = new AdminController(pg, users, groupsService, access);
  return { controller, access, domains, groups, members, pg, users, groupsService };
}

const as = <T>(user: RequestUser, via: RequestUser["via"], fn: () => T, tokenScope?: ApiTokenScope) =>
  runAsUser({ ...user, via, ...(tokenScope ? { tokenScope } : {}) }, fn);
const asToken = <T>(user: RequestUser, fn: () => T, scope: ApiTokenScope = "admin") => as(user, "token", fn, scope);
const asSession = <T>(user: RequestUser, fn: () => T) => as(user, "session", fn);

describe("adminTokenAllowed", () => {
  it("lets an admin token reach the domain and group routes", () => {
    for (const [method, path] of [
      ["GET", "/api/v1/admin/domains"],
      ["POST", "/api/v1/admin/domains"],
      ["GET", "/api/v1/admin/groups"],
      ["POST", "/api/v1/admin/groups"],
      ["PATCH", "/api/v1/admin/groups/g-1"],
      ["DELETE", "/api/v1/admin/groups/hey%40loftcheck.com"],
      ["PUT", "/api/v1/admin/groups/g-1/members/kim%40gmail.com"],
      ["DELETE", "/api/v1/admin/groups/g-1/members/kim%40gmail.com"],
      ["DELETE", "/api/v1/token"],
    ]) {
      expect(adminTokenAllowed(method!, path!), `${method} ${path}`).toBe(true);
    }
  });

  it("keeps it off mail, the rest of the admin API and token management", () => {
    for (const [method, path] of [
      ["GET", "/api/v1/admin/overview"],
      ["POST", "/api/v1/admin/users/x/logins"],
      ["DELETE", "/api/v1/admin/users/x/logins/a%40b.com"],
      ["POST", "/api/v1/admin/mailbox-invites"],
      ["DELETE", "/api/v1/admin/domains"],
      ["PUT", "/api/v1/admin/groups/g-1"],
      ["GET", "/api/v1/admin/groups/g-1/members/x/y"],
      ["GET", "/api/v1/search"],
      ["GET", "/api/v1/me"],
      ["POST", "/api/v1/send"],
      ["POST", "/api/v1/api-tokens"],
      ["GET", "/api/v1/api-tokens/grant"],
    ]) {
      expect(adminTokenAllowed(method!, path!), `${method} ${path}`).toBe(false);
    }
  });
});

describe("the middleware with an admin token", () => {
  /** api_tokens with one token of each scope, all Steve's. */
  function setup() {
    const tokens: Record<string, { scope: ApiTokenScope; userId: string }> = {};
    const mint = (scope: ApiTokenScope, userId = PLATFORM.id) => {
      const t = generateApiToken();
      tokens[hashApiToken(t)] = { scope, userId };
      return t;
    };
    const pg = {
      systemQuery: vi.fn(async (text: string, params: any[] = []) => {
        if (text.startsWith("SELECT id, user_id, scope FROM api_tokens")) {
          const t = tokens[params[0]];
          return { rows: t ? [{ id: "t", user_id: t.userId, scope: t.scope }] : [] };
        }
        return { rows: [], rowCount: 1 };
      }),
    } as any;
    const users = { byId: vi.fn(async (id: string) => [PLATFORM, MAIN_ADMIN].find((u) => u.id === id) ?? null), signIn: vi.fn() } as any;
    return { middleware: new AuthMiddleware(users, new ApiTokensService(pg)), mint };
  }

  async function call(middleware: AuthMiddleware, method: string, path: string, token: string) {
    let status = 200;
    let ranAs: RequestUser | undefined;
    const res = { status: (s: number) => ((status = s), res), json: () => res } as any;
    await middleware.use({ method, originalUrl: path, headers: { authorization: `Bearer ${token}` } } as any, res, () => {
      ranAs = currentUser();
    });
    return { status, ranAs };
  }

  it("runs as its owner, marked as an admin token, on the group and domain routes", async () => {
    const { middleware, mint } = setup();
    const token = mint("admin");
    for (const [method, path] of [["GET", "/api/v1/admin/domains"], ["POST", "/api/v1/admin/groups"], ["PUT", "/api/v1/admin/groups/g-1/members/u"]]) {
      const r = await call(middleware, method!, path!, token);
      expect(r.status).toBe(200);
      expect(r.ranAs).toMatchObject({ id: PLATFORM.id, via: "token", tokenScope: "admin" });
    }
  });

  it("is refused everywhere else, mail included", async () => {
    const { middleware, mint } = setup();
    const token = mint("admin");
    for (const [method, path] of [["GET", "/api/v1/search"], ["GET", "/api/v1/me"], ["GET", "/api/v1/admin/overview"], ["POST", "/api/v1/api-tokens"]]) {
      expect((await call(middleware, method!, path!, token)).status, `${method} ${path}`).toBe(403);
    }
  });

  it("doesn't open the admin API to other tokens", async () => {
    const { middleware, mint } = setup();
    for (const scope of ["full", "read", "send"] as const) {
      const r = await call(middleware, "POST", "/api/v1/admin/groups", mint(scope));
      expect(r.status, scope).toBe(403);
      expect(r.ranAs).toBeUndefined();
    }
  });

  it("refuses an unknown or revoked admin-route token", async () => {
    const { middleware } = setup();
    expect((await call(middleware, "GET", "/api/v1/admin/groups", generateApiToken())).status).toBe(401);
  });
});

describe("AdminAccess.require", () => {
  it("takes an admin token only where the handler allows it", async () => {
    const { access } = world();
    await expect(asToken(PLATFORM, () => access.require({ token: true }))).resolves.toMatchObject({ id: PLATFORM.id });
    await expect(asToken(PLATFORM, () => access.require())).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("never takes a token of another scope, or an Aegis token", async () => {
    const { access } = world();
    for (const scope of ["full", "read", "send"] as const) {
      await expect(asToken(PLATFORM, () => access.require({ token: true }), scope)).rejects.toBeInstanceOf(ForbiddenException);
    }
    await expect(as(PLATFORM, "aegis", () => access.require({ token: true }))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("refuses a token whose owner is no longer an admin", async () => {
    const { access } = world();
    await expect(asToken(MEMBER, () => access.require({ token: true }))).rejects.toThrow("Admins only");
  });

  it("still takes the signed-in session", async () => {
    const { access } = world();
    await expect(asSession(MAIN_ADMIN, () => access.require({ token: true }))).resolves.toMatchObject({ id: MAIN_ADMIN.id });
  });
});

describe("hosted domains", () => {
  it("lists the domains of the organizations the admin administers", async () => {
    const { controller } = world();
    const names = async (u: RequestUser) => (await asToken(u, () => controller.listDomains())).map((d) => d.name);
    expect(await names(PLATFORM)).toEqual(["bugmole.com", "loftcheck.com"]);
    expect(await names(MAIN_ADMIN)).toEqual(["loftcheck.com"]);
    expect(await names(BUG_ADMIN)).toEqual(["bugmole.com"]);
    const [bug] = await asToken(BUG_ADMIN, () => controller.listDomains());
    expect(bug).toMatchObject({ organization: "bugmole-mail", organizationName: "mail.bugmole.com" });
  });

  it("lets a platform admin host a new domain, once", async () => {
    const { controller, domains } = world();
    const added = await asToken(PLATFORM, () => controller.addDomain({ name: " Example.ORG. " }));
    expect(added).toMatchObject({ name: "example.org", organization: "missive" });
    expect(domains.has("example.org")).toBe(true);
    await expect(asToken(PLATFORM, () => controller.addDomain({ name: "example.org" }))).rejects.toBeInstanceOf(ConflictException);
  });

  it("refuses organization admins: a domain decides whose mail the server takes", async () => {
    const { controller, domains } = world();
    await expect(asToken(MAIN_ADMIN, () => controller.addDomain({ name: "example.org" }))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(asSession(BUG_ADMIN, () => controller.addDomain({ name: "example.org" }))).rejects.toBeInstanceOf(ForbiddenException);
    expect(domains.has("example.org")).toBe(false);
  });

  it("refuses what isn't a domain name", async () => {
    const { controller } = world();
    for (const name of ["", "localhost", "a@b.com", "-bad.com", "bad-.com", "x..com", "spa ce.com", "http://x.com", "x.c", 42]) {
      await expect(asToken(PLATFORM, () => controller.addDomain({ name })), String(name)).rejects.toBeInstanceOf(BadRequestException);
    }
  });
});

describe("groups with an admin token", () => {
  it("creates hey@loftcheck.com, adds members by email with roles, and deletes it", async () => {
    const { controller, groups, members } = world();
    const group = await asToken(MAIN_ADMIN, () => controller.createGroup({ address: "Hey@Loftcheck.com", name: "Loftcheck support" }));
    expect(group).toMatchObject({ address: "hey@loftcheck.com", domain: "loftcheck.com" });

    // By sign-in email, by another login, by mailbox address, and by id.
    await asToken(MAIN_ADMIN, () => controller.setMember("hey@loftcheck.com", "ann@theaiinc.com", { role: "owner" }));
    await asToken(MAIN_ADMIN, () => controller.setMember(group.id, "kim.work@example.com", { role: "member" }));
    const { members: after } = await asToken(MAIN_ADMIN, () => controller.setMember(group.id, "KIM@loftcheck.com", { role: "moderator" }));
    expect(after.map((m) => [m.email, m.role])).toEqual([["ann@theaiinc.com", "owner"], ["kim@gmail.com", "moderator"]]);
    await asToken(MAIN_ADMIN, () => controller.setMember(group.id, PLATFORM.id, { role: "member" }));
    expect(members).toHaveLength(3);

    const listed = await asToken(MAIN_ADMIN, () => controller.listGroups());
    expect(listed).toHaveLength(1);
    expect(listed[0]!.members).toHaveLength(3);

    const { members: left } = await asToken(MAIN_ADMIN, () => controller.removeMember("hey@loftcheck.com", "kim@gmail.com"));
    expect(left.map((m) => m.email)).toEqual(["ann@theaiinc.com", "steve@theaiinc.com"]);
    await expect(asToken(MAIN_ADMIN, () => controller.removeMember(group.id, "kim@gmail.com"))).rejects.toBeInstanceOf(NotFoundException);

    await asToken(MAIN_ADMIN, () => controller.deleteGroup("hey@loftcheck.com"));
    expect(groups).toHaveLength(0);
  });

  it("keeps an admin to their own organizations' domains and people", async () => {
    const { controller } = world();
    await expect(asToken(BUG_ADMIN, () => controller.createGroup({ address: "hey@loftcheck.com" }))).rejects.toBeInstanceOf(ForbiddenException);
    const group = await asToken(MAIN_ADMIN, () => controller.createGroup({ address: "hey@loftcheck.com" }));
    // Bugmole's admin can't see, change or delete Loftcheck's group.
    expect(await asToken(BUG_ADMIN, () => controller.listGroups())).toEqual([]);
    await expect(asToken(BUG_ADMIN, () => controller.setMember(group.id, BUG_ADMIN.email, { role: "owner" }))).rejects.toBeInstanceOf(NotFoundException);
    await expect(asToken(BUG_ADMIN, () => controller.deleteGroup("hey@loftcheck.com"))).rejects.toBeInstanceOf(NotFoundException);
    // Loftcheck's admin can't add someone from Bugmole's organization.
    await expect(asToken(MAIN_ADMIN, () => controller.setMember(group.id, "bo@bugmole.com", { role: "member" }))).rejects.toThrow("No such user");
    await expect(asToken(MAIN_ADMIN, () => controller.setMember(group.id, "nobody@nowhere.com", { role: "member" }))).rejects.toThrow("No such user");
  });

  it("checks the role and the address", async () => {
    const { controller } = world();
    const group = await asToken(PLATFORM, () => controller.createGroup({ address: "hey@loftcheck.com" }));
    await expect(asToken(PLATFORM, () => controller.setMember(group.id, MEMBER.email, { role: "admin" }))).rejects.toBeInstanceOf(BadRequestException);
    await expect(asToken(PLATFORM, () => controller.createGroup({ address: "hey" }))).rejects.toBeInstanceOf(BadRequestException);
    await expect(asToken(PLATFORM, () => controller.createGroup({ address: "hey@loftcheck.com" }))).rejects.toBeInstanceOf(ConflictException);
    await expect(asToken(PLATFORM, () => controller.createGroup({ address: "hey@unhosted.com" }))).rejects.toBeInstanceOf(ConflictException);
  });

  it("can't reach the console's other routes with a token", async () => {
    const { controller } = world();
    await expect(asToken(PLATFORM, () => controller.overview())).rejects.toBeInstanceOf(ForbiddenException);
    await expect(asToken(PLATFORM, () => controller.linkLogin(MEMBER.id, { email: "x@gmail.com" }))).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe("the admin command line's sign-in (grant page, scope=admin)", () => {
  const CALLBACK = "http://127.0.0.1:51825/callback";
  const STATE = "abcdefghijklmnopqrstuvwxyz012345";

  function setup() {
    const created: { name: string; scope: ApiTokenScope | undefined; userId: string }[] = [];
    const tokens = {
      create: vi.fn(async (name: string, scope?: ApiTokenScope) => {
        created.push({ name, scope, userId: currentUser()!.id });
        return { id: "t1", name, prefix: "abcdefgh", createdAt: new Date().toISOString(), token: `msv_${"A".repeat(43)}` };
      }),
    } as unknown as ApiTokensService;
    const users = { adminScope: vi.fn(async (id: string) => SCOPES[id] ?? null) } as any;
    return { controller: new ApiTokenGrantController(tokens, users), created, users };
  }
  function fakeRes() {
    const out = { status: 200, body: "" };
    const res: any = { setHeader: () => res, status: (s: number) => ((out.status = s), res), type: () => res, send: (b: string) => ((out.body = b), res) };
    return { res, out };
  }
  const grantFrom = (html: string) => JSON.parse(/grant: ("[^"]+")/.exec(html)![1]!) as string;
  const req = { headers: { "sec-fetch-site": "same-origin" } } as any;

  it("accepts only the admin command line's loopback listener", () => {
    expect(adminCliCallback(CALLBACK)).toBe(CALLBACK);
    for (const bad of ["http://127.0.0.1:51824/callback", "http://localhost:51825/callback", "http://127.0.0.1:51825/callback?x=1", "https://127.0.0.1:51825/callback"]) {
      expect(adminCliCallback(bad), bad).toBeNull();
    }
  });

  it("gives a signed-in admin an admin token, sent to the loopback callback", async () => {
    const { controller, created } = setup();
    const { res, out } = fakeRes();
    await asSession(MAIN_ADMIN, () => controller.ask(res, CALLBACK, STATE, undefined, undefined, undefined, undefined, undefined, "admin"));
    expect(out.status).toBe(200);
    expect(out.body).toContain("manage mail hosting");
    const { redirect } = await asSession(MAIN_ADMIN, () => controller.allow(req, { grant: grantFrom(out.body) }));
    expect(redirect.startsWith(`${CALLBACK}?state=${STATE}#token=msv_`)).toBe(true);
    expect(created).toEqual([{ name: "Missive admin CLI", scope: "admin", userId: MAIN_ADMIN.id }]);
  });

  it("refuses someone who isn't an admin", async () => {
    const { controller, created } = setup();
    const { res, out } = fakeRes();
    await asSession(MEMBER, () => controller.ask(res, CALLBACK, STATE, undefined, undefined, undefined, undefined, undefined, "admin"));
    expect(out.status).toBe(403);
    expect(created).toEqual([]);
  });

  it("refuses the grant if they stopped being an admin before clicking Allow", async () => {
    const { controller, created, users } = setup();
    const { res, out } = fakeRes();
    await asSession(MAIN_ADMIN, () => controller.ask(res, CALLBACK, STATE, undefined, undefined, undefined, undefined, undefined, "admin"));
    users.adminScope.mockResolvedValue(null);
    await expect(asSession(MAIN_ADMIN, () => controller.allow(req, { grant: grantFrom(out.body) }))).rejects.toBeInstanceOf(ForbiddenException);
    expect(created).toEqual([]);
  });

  it("never sends an admin token to Arcana's port or another callback", async () => {
    const { controller } = setup();
    for (const callback of ["http://127.0.0.1:51824/callback", "http://127.0.0.1:9999/callback", "https://evil.example/callback"]) {
      const { res, out } = fakeRes();
      await asSession(PLATFORM, () => controller.ask(res, callback, STATE, undefined, undefined, undefined, undefined, undefined, "admin"));
      expect(out.status, callback).toBe(400);
    }
  });

  it("still gives Arcana's loopback flow its usual token", async () => {
    const { controller, created } = setup();
    const { res, out } = fakeRes();
    asSession(PLATFORM, () => controller.ask(res, "http://127.0.0.1:51824/callback", STATE));
    await asSession(PLATFORM, () => controller.allow(req, { grant: grantFrom(out.body) }));
    expect(created[0]).toMatchObject({ name: "Arcana", scope: undefined });
  });
});

beforeEach(() => vi.clearAllMocks());
