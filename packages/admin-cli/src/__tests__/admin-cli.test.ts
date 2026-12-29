import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { AdminClient, ApiError } from "../client";
import { grantUrl, loadConfig, login, saveConfig, LOGIN_CALLBACK } from "../auth";
import { handle, serve, TOOLS } from "../mcp";
import { main, parseArgs } from "../cli";

const TOKEN = `msv_${"A".repeat(43)}`;
const URL_ = "https://missive.example";

/** A fetch that records requests and answers from a table of "METHOD /path" → [status, body]. */
function fakeFetch(answers: Record<string, [number, unknown]> = {}) {
  const calls: { method: string; url: string; headers: Record<string, string>; body?: any }[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    calls.push({ method, url, headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(init.body as string) : undefined });
    const key = `${method} ${url.replace(URL_, "")}`;
    const [status, body] = answers[key] ?? [200, {}];
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  });
  return { fn, calls };
}

describe("AdminClient", () => {
  it("calls the admin routes with the token, encoding addresses", async () => {
    const { fn, calls } = fakeFetch();
    const c = new AdminClient(`${URL_}/`, TOKEN, fn);
    await c.listDomains();
    await c.addDomain("loftcheck.com");
    await c.listGroups();
    await c.createGroup("hey@loftcheck.com", "Loftcheck support");
    await c.setMember("hey@loftcheck.com", "ann@theaiinc.com", "owner");
    await c.removeMember("hey@loftcheck.com", "kim@gmail.com");
    await c.renameGroup("hey@loftcheck.com", "Support");
    await c.deleteGroup("hey@loftcheck.com");
    await c.revokeToken();
    expect(calls.map((x) => `${x.method} ${x.url.replace(URL_, "")}`)).toEqual([
      "GET /api/v1/admin/domains",
      "POST /api/v1/admin/domains",
      "GET /api/v1/admin/groups",
      "POST /api/v1/admin/groups",
      "PUT /api/v1/admin/groups/hey%40loftcheck.com/members/ann%40theaiinc.com",
      "DELETE /api/v1/admin/groups/hey%40loftcheck.com/members/kim%40gmail.com",
      "PATCH /api/v1/admin/groups/hey%40loftcheck.com",
      "DELETE /api/v1/admin/groups/hey%40loftcheck.com",
      "DELETE /api/v1/token",
    ]);
    expect(calls.every((x) => x.headers.Authorization === `Bearer ${TOKEN}`)).toBe(true);
    expect(calls[1]!.body).toEqual({ name: "loftcheck.com" });
    expect(calls[3]!.body).toEqual({ address: "hey@loftcheck.com", name: "Loftcheck support" });
    expect(calls[4]!.body).toEqual({ role: "owner" });
  });

  it("turns the API's errors into messages", async () => {
    const { fn } = fakeFetch({
      "POST /api/v1/admin/domains": [403, { statusCode: 403, message: "Only platform admins can host a new domain" }],
      "GET /api/v1/admin/groups": [403, { error: "This token can only manage hosted domains and groups" }],
      "GET /api/v1/admin/domains": [502, "Bad gateway"],
    });
    const c = new AdminClient(URL_, TOKEN, fn);
    await expect(c.addDomain("x.com")).rejects.toThrow("403: Only platform admins can host a new domain");
    await expect(c.listGroups()).rejects.toThrow("403: This token can only manage hosted domains and groups");
    await expect(c.listDomains()).rejects.toBeInstanceOf(ApiError);
  });

  it("refuses a role it doesn't know before calling", async () => {
    const { fn } = fakeFetch();
    await expect(new AdminClient(URL_, TOKEN, fn).setMember("g", "p", "admin" as any)).rejects.toThrow("owner, moderator or member");
    expect(fn).not.toHaveBeenCalled();
  });
});

describe("the token", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "missive-admin-"));

  it("prefers MISSIVE_ADMIN_TOKEN, else the saved file, and says how to log in", () => {
    const env = { MISSIVE_ADMIN_CONFIG: join(dir(), "admin.json") };
    expect(() => loadConfig(env)).toThrow("missive-admin login");
    saveConfig({ url: URL_, token: TOKEN }, env);
    expect(loadConfig(env)).toEqual({ url: URL_, token: TOKEN });
    const other = `msv_${"B".repeat(43)}`;
    expect(loadConfig({ ...env, MISSIVE_ADMIN_TOKEN: other, MISSIVE_URL: "https://staging.example/" })).toEqual({ url: "https://staging.example", token: other });
    expect(() => loadConfig({ MISSIVE_ADMIN_TOKEN: "hunter2" })).toThrow("isn't a Missive API token");
  });

  it("saves it readable only by its owner", () => {
    const env = { MISSIVE_ADMIN_CONFIG: join(dir(), "sub", "admin.json") };
    const path = saveConfig({ url: URL_, token: TOKEN }, env);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ url: URL_, token: TOKEN });
  });

  it("asks the grant page for an admin token at the loopback callback", () => {
    const u = new URL(grantUrl(`${URL_}/`, "s".repeat(32)));
    expect(u.origin + u.pathname).toBe(`${URL_}/api/v1/api-tokens/grant`);
    expect(Object.fromEntries(u.searchParams)).toEqual({ callback: LOGIN_CALLBACK, state: "s".repeat(32), scope: "admin", name: "Missive admin CLI" });
  });
});

describe("login through the browser", () => {
  /** Plays the browser: the grant page sends it to the callback with the token in the fragment, and the page posts it back. */
  const browser = (port: number, change: (f: Record<string, string>) => Record<string, string> = (f) => f) => async (target: string) => {
    const state = new URL(target).searchParams.get("state")!;
    const page = await fetch(`http://127.0.0.1:${port}/callback?state=${state}`);
    expect(await page.text()).toContain("location.hash");
    await fetch(`http://127.0.0.1:${port}/done`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: `http://127.0.0.1:${port}` },
      body: JSON.stringify(change({ token: TOKEN, state })),
    });
  };

  it("resolves with the token the browser hands back", async () => {
    const port = 51900 + Math.floor(Math.random() * 50);
    await expect(login({ url: URL_, port, say: () => {}, open: (t) => void browser(port)(t) })).resolves.toBe(TOKEN);
  });

  it("ignores a hand-back with another state, and stops on Deny", async () => {
    const port = 51950 + Math.floor(Math.random() * 40);
    const done = login({ url: URL_, port, say: () => {}, timeoutMs: 3000, open: (t) => void browser(port, (f) => ({ ...f, state: "forged-state-forged-state" }))(t).then(() => browser(port, (f) => ({ state: f.state!, error: "access_denied" }))(t)) });
    await expect(done).rejects.toThrow("Denied in the browser.");
  });
});

describe("the MCP server", () => {
  const client = () => new AdminClient(URL_, TOKEN, fakeFetch({ "GET /api/v1/admin/domains": [200, [{ name: "loftcheck.com", organization: "missive", organizationName: "The AI Inc", createdAt: "x" }]] }).fn);

  it("introduces itself and lists the tools", async () => {
    const init: any = await handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }, client);
    expect(init.result).toMatchObject({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "missive-admin" } });
    const list: any = await handle({ jsonrpc: "2.0", id: 2, method: "tools/list" }, client);
    expect(list.result.tools.map((t: any) => t.name)).toEqual([
      "list_domains", "add_domain", "list_groups", "create_group", "set_group_member", "remove_group_member", "delete_group",
    ]);
    expect(list.result.tools.find((t: any) => t.name === "delete_group").annotations.destructiveHint).toBe(true);
    expect(list.result.tools.every((t: any) => !("run" in t))).toBe(true);
    expect(await handle({ jsonrpc: "2.0", method: "notifications/initialized" }, client)).toBeNull();
  });

  it("calls the API for a tool, and reports errors as tool errors", async () => {
    const ok: any = await handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_domains", arguments: {} } }, client);
    expect(JSON.parse(ok.result.content[0].text)[0].name).toBe("loftcheck.com");
    expect(ok.result.structuredContent.items).toHaveLength(1);
    const missing: any = await handle({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "create_group", arguments: {} } }, client);
    expect(missing.result).toMatchObject({ isError: true, content: [{ text: "address is required" }] });
    const loggedOut: any = await handle({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "list_groups" } }, () => {
      throw new Error("Not logged in. Run `missive-admin login` (or set MISSIVE_ADMIN_TOKEN).");
    });
    expect(loggedOut.result.isError).toBe(true);
    expect(loggedOut.result.content[0].text).toContain("missive-admin login");
    const unknown: any = await handle({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "nope" } }, client);
    expect(unknown.error.code).toBe(-32602);
  });

  it("handles calls in the order they came, so a delete never overtakes an add", async () => {
    const order: string[] = [];
    const slow = new AdminClient(URL_, TOKEN, (async (url: string, init: RequestInit = {}) => {
      if (init.method === "PUT") await new Promise((r) => setTimeout(r, 30));
      order.push(init.method ?? "GET");
      return new Response("{}", { status: 200 });
    }) as any);
    const input = new PassThrough();
    const output = new PassThrough();
    output.resume();
    const done = serve(() => slow, input, output);
    const call = (id: number, name: string, args: object) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    input.write(`${call(1, "set_group_member", { group: "g", person: "p", role: "owner" })}\n${call(2, "delete_group", { group: "g" })}\n`);
    input.end();
    await done;
    expect(order).toEqual(["PUT", "DELETE"]);
  });

  it("speaks newline-delimited JSON-RPC on stdio", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let text = "";
    output.on("data", (c) => (text += c));
    const done = serve(client, input, output);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\nnot json\n`);
    input.end();
    await done;
    const lines = text.trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.find((l) => l.id === 1).result.tools).toHaveLength(TOOLS.length);
    expect(lines.find((l) => l.error)?.error.code).toBe(-32700);
  });
});

describe("the command line", () => {
  it("reads arguments and flags", () => {
    expect(parseArgs(["groups", "create", "hey@loftcheck.com", "--name", "Loftcheck support", "--json"])).toEqual({
      args: ["groups", "create", "hey@loftcheck.com"],
      flags: { name: "Loftcheck support", json: true },
    });
    expect(parseArgs(["members", "add", "g", "p", "--role=owner"]).flags).toEqual({ role: "owner" });
  });

  function run(argv: string[], answers: Record<string, [number, unknown]> = {}, env: NodeJS.ProcessEnv = { MISSIVE_ADMIN_TOKEN: TOKEN, MISSIVE_URL: URL_ }) {
    const out: string[] = [];
    const err: string[] = [];
    const { fn, calls } = fakeFetch(answers);
    const code = main(argv, { out: (s) => out.push(s), err: (s) => err.push(s), env, client: (url, token) => new AdminClient(url, token, fn) });
    return code.then((c) => ({ code: c, out: out.join("\n"), err: err.join("\n"), calls }));
  }

  it("creates a group and adds members with roles", async () => {
    const group = { id: "g-1", address: "hey@loftcheck.com", domain: "loftcheck.com", createdAt: "x" };
    const created = await run(["groups", "create", "hey@loftcheck.com", "--name", "Loftcheck support"], { "POST /api/v1/admin/groups": [200, group] });
    expect(created.code).toBe(0);
    expect(created.out).toContain("Created hey@loftcheck.com");
    const members = { members: [{ userId: "u", email: "ann@theaiinc.com", role: "owner", mailboxes: [] }] };
    const added = await run(["members", "add", "hey@loftcheck.com", "ann@theaiinc.com", "--role", "owner"], {
      "PUT /api/v1/admin/groups/hey%40loftcheck.com/members/ann%40theaiinc.com": [200, members],
    });
    expect(added.calls[0]!.body).toEqual({ role: "owner" });
    expect(added.out).toContain("owner     ann@theaiinc.com");
    const byPosition = await run(["members", "role", "hey@loftcheck.com", "ann@theaiinc.com", "moderator"]);
    expect(byPosition.calls[0]!.body).toEqual({ role: "moderator" });
    const defaulted = await run(["members", "add", "hey@loftcheck.com", "kim@gmail.com"]);
    expect(defaulted.calls[0]!.body).toEqual({ role: "member" });
  });

  it("asks for --yes before deleting a group", async () => {
    const refused = await run(["groups", "delete", "hey@loftcheck.com"]);
    expect(refused.code).toBe(2);
    expect(refused.err).toContain("--yes");
    expect(refused.calls).toHaveLength(0);
    const deleted = await run(["groups", "delete", "hey@loftcheck.com", "--yes"]);
    expect(deleted.code).toBe(0);
    expect(deleted.calls[0]).toMatchObject({ method: "DELETE" });
  });

  it("prints JSON with --json, and the API's refusal as an error", async () => {
    const listed = await run(["domains", "--json"], { "GET /api/v1/admin/domains": [200, [{ name: "loftcheck.com" }]] });
    expect(JSON.parse(listed.out)).toEqual([{ name: "loftcheck.com" }]);
    const refused = await run(["domains", "add", "example.org"], { "POST /api/v1/admin/domains": [403, { message: "Only platform admins can host a new domain" }] });
    expect(refused.code).toBe(1);
    expect(refused.err).toBe("403: Only platform admins can host a new domain");
  });

  it("says how to log in, and rejects bad roles and unknown commands", async () => {
    const env = { MISSIVE_ADMIN_CONFIG: join(mkdtempSync(join(tmpdir(), "missive-admin-")), "none.json") };
    expect((await run(["groups"], {}, env)).err).toContain("missive-admin login");
    expect((await run(["members", "add", "g", "p", "--role", "admin"])).code).toBe(2);
    expect((await run(["frobnicate"])).code).toBe(2);
  });
});
