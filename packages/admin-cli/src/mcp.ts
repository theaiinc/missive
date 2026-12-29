import { createInterface } from "node:readline";
import { AdminClient, ROLES, type Role } from "./client";

/**
 * `missive-admin mcp`: the same operations as the command line, as Model
 * Context Protocol tools over stdio (newline-delimited JSON-RPC 2.0), so an
 * agent can manage hosted mail without the admin console. It uses the same
 * admin token as the command line (`missive-admin login` or
 * MISSIVE_ADMIN_TOKEN); with none, every tool says how to log in.
 */

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const VERSION = "0.1.0";

type Tool = {
  name: string;
  title: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[]; additionalProperties: false };
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint: false };
  run: (client: AdminClient, args: Record<string, unknown>) => Promise<unknown>;
};

const str = (description: string) => ({ type: "string", description });
const GROUP = str("The group's address, like hey@loftcheck.com (or its id)");
const PERSON = str("The person's sign-in email, one of their mailbox addresses, or their user id. They must have signed in to Missive once.");

const arg = (args: Record<string, unknown>, key: string): string => {
  const v = args[key];
  if (typeof v !== "string" || !v.trim()) throw new Error(`${key} is required`);
  return v.trim();
};

export const TOOLS: Tool[] = [
  {
    name: "list_domains",
    title: "List hosted domains",
    description: "The domains Missive hosts mail for, in the organizations you administer, with the organization each belongs to.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: (c) => c.listDomains(),
  },
  {
    name: "add_domain",
    title: "Host a domain",
    description:
      "Hosts a new domain so mailboxes and groups can be made at it. Platform admins only. Mail only arrives once Cloudflare Email Routing sends the domain's addresses to the missive Worker.",
    inputSchema: { type: "object", properties: { name: str("The domain, like loftcheck.com") }, required: ["name"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: (c, a) => c.addDomain(arg(a, "name")),
  },
  {
    name: "list_groups",
    title: "List email groups",
    description: "Email groups (shared addresses such as a support inbox) in the organizations you administer, with their members and roles.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: (c) => c.listGroups(),
  },
  {
    name: "create_group",
    title: "Create an email group",
    description: "Creates an email group at a hosted domain, like hey@loftcheck.com. Its mail goes to every member; owners and moderators may send as it.",
    inputSchema: {
      type: "object",
      properties: { address: str("The group's full address, like hey@loftcheck.com"), name: str("A display name, like Loftcheck support (optional)") },
      required: ["address"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: (c, a) => c.createGroup(arg(a, "address"), typeof a.name === "string" && a.name.trim() ? a.name.trim() : undefined),
  },
  {
    name: "set_group_member",
    title: "Add a group member or change their role",
    description: "Adds someone to a group with a role, or changes their role. owner and moderator may send as the group; member only receives its mail.",
    inputSchema: {
      type: "object",
      properties: { group: GROUP, person: PERSON, role: { type: "string", enum: [...ROLES], description: "owner, moderator or member" } },
      required: ["group", "person", "role"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: (c, a) => c.setMember(arg(a, "group"), arg(a, "person"), arg(a, "role") as Role),
  },
  {
    name: "remove_group_member",
    title: "Remove a group member",
    description: "Takes someone out of a group: they stop getting its mail and can't send as it.",
    inputSchema: { type: "object", properties: { group: GROUP, person: PERSON }, required: ["group", "person"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    run: (c, a) => c.removeMember(arg(a, "group"), arg(a, "person")),
  },
  {
    name: "delete_group",
    title: "Delete an email group",
    description: "Deletes a group and its memberships. Mail to its address is no longer delivered. This can't be undone.",
    inputSchema: { type: "object", properties: { group: GROUP }, required: ["group"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    run: (c, a) => c.deleteGroup(arg(a, "group")),
  },
];

type Message = { jsonrpc?: string; id?: string | number | null; method?: string; params?: any };

/**
 * Answers one JSON-RPC message; null for notifications. `client` is made on
 * first use, so the server starts (and lists its tools) before anyone logs in.
 */
export async function handle(message: Message, client: () => AdminClient): Promise<object | null> {
  const { id, method, params } = message;
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, text: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message: text } });
  if (typeof method !== "string") return id === undefined ? null : fail(-32600, "Invalid request");
  if (id === undefined || id === null) return null; // notifications: initialized, cancelled…
  switch (method) {
    case "initialize": {
      const asked = params?.protocolVersion;
      return reply({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "missive-admin", title: "Missive admin", version: VERSION },
        instructions:
          "Manage Missive's hosted mail: domains and email groups (shared inboxes). Everything is limited to the organizations the signed-in admin administers. Ask before delete_group or remove_group_member.",
      });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS.map(({ run: _, ...tool }) => tool) });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === params?.name);
      if (!tool) return fail(-32602, `Unknown tool: ${params?.name}`);
      try {
        const result = await tool.run(client(), (params?.arguments ?? {}) as Record<string, unknown>);
        return reply({ content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: Array.isArray(result) ? { items: result } : result });
      } catch (e) {
        return reply({ content: [{ type: "text", text: (e as Error).message }], isError: true });
      }
    }
    default:
      return fail(-32601, `Method not found: ${method}`);
  }
}

/**
 * Serves MCP on stdin/stdout until stdin closes. Logs go to stderr, never stdout.
 * Messages are handled one at a time, in order: a delete sent after an add
 * never overtakes it.
 */
export function serve(client: () => AdminClient, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<void> {
  let made: AdminClient | undefined;
  const lazy = () => (made ??= client());
  const lines = createInterface({ input, crlfDelay: Infinity });
  let queue: Promise<void> = Promise.resolve();
  lines.on("line", (line) => {
    if (!line.trim()) return;
    queue = queue.then(
      async () => {
        let message: Message;
        try {
          message = JSON.parse(line);
        } catch {
          output.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`);
          return;
        }
        const answer = await handle(message, lazy);
        if (answer) output.write(`${JSON.stringify(answer)}\n`);
      },
    );
  });
  return new Promise((resolve) => lines.on("close", () => void queue.then(() => resolve())));
}
