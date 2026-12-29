#!/usr/bin/env node
import { AdminClient, ROLES, type Group, type Role } from "./client";
import { apiUrl, configPath, forgetConfig, loadConfig, login, saveConfig } from "./auth";
import { serve } from "./mcp";

export const USAGE = `missive-admin: manage Missive's hosted mail (domains and email groups) from a terminal or an agent.

  missive-admin login [--name <token name>]     sign in through the browser (Aegis) and save an admin token
  missive-admin logout                          revoke the saved token and forget it
  missive-admin whoami                          the API and token in use (never the token itself)

  missive-admin domains                         list hosted domains
  missive-admin domains add <domain>            host a domain (platform admins)

  missive-admin groups                          list groups and their members
  missive-admin groups create <address> [--name <display name>]
  missive-admin groups rename <group> [--name <display name>]
  missive-admin groups delete <group> --yes
  missive-admin members add <group> <person> [--role owner|moderator|member]   (default: member)
  missive-admin members role <group> <person> <owner|moderator|member>
  missive-admin members remove <group> <person>

  missive-admin mcp                             serve these as MCP tools over stdio

<group> is its address (hey@loftcheck.com) or id. <person> is their sign-in email, a mailbox
address of theirs, or their id; they must have signed in to Missive once.

Options: --json (print the API's JSON), --url <api> (default MISSIVE_URL, else the one saved at
login, else https://missive.theaiinc.com). The token comes from MISSIVE_ADMIN_TOKEN, else the file
login saves (${"$"}XDG_CONFIG_HOME/missive/admin.json, mode 0600).`;

type Parsed = { args: string[]; flags: Record<string, string | true> };

/** Positional arguments and --flags (`--name X`, `--name=X`, bare `--yes`). */
export function parseArgs(argv: string[]): Parsed {
  const args: string[] = [];
  const flags: Record<string, string | true> = {};
  const valued = new Set(["name", "role", "url"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      args.push(...argv.slice(i + 1));
      break;
    }
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(a);
    if (!m) args.push(a);
    else if (m[2] !== undefined) flags[m[1]!] = m[2];
    else if (valued.has(m[1]!) && i + 1 < argv.length) flags[m[1]!] = argv[++i]!;
    else flags[m[1]!] = true;
  }
  return { args, flags };
}

const flag = (p: Parsed, key: string) => (typeof p.flags[key] === "string" ? (p.flags[key] as string) : undefined);

function role(value: string | undefined): Role {
  const r = (value ?? "member").toLowerCase();
  if (!ROLES.includes(r as Role)) throw new UsageError("The role is owner, moderator or member");
  return r as Role;
}

class UsageError extends Error {}

function need(args: string[], count: number, what: string): string[] {
  if (args.length < count) throw new UsageError(`Missing ${what}. See missive-admin --help.`);
  return args;
}

const groupLines = (groups: Group[]) =>
  groups.length
    ? groups
        .map((g) =>
          [
            `${g.address}${g.name ? `  (${g.name})` : ""}  id ${g.id}`,
            ...(g.members ?? []).map((m) => `    ${m.role.padEnd(9)} ${m.email}${m.name ? `  ${m.name}` : ""}`),
            ...(g.members && !g.members.length ? ["    (no members)"] : []),
          ].join("\n"),
        )
        .join("\n")
    : "No groups.";

export type Io = { out: (s: string) => void; err: (s: string) => void; env: NodeJS.ProcessEnv; client?: (url: string, token: string) => AdminClient };

/** Runs one command; resolves with the exit code. */
export async function main(argv: string[], io: Io = { out: (s) => process.stdout.write(`${s}\n`), err: (s) => process.stderr.write(`${s}\n`), env: process.env }): Promise<number> {
  const p = parseArgs(argv);
  const [command, sub, ...rest] = p.args;
  const json = p.flags.json === true;
  const makeClient = () => {
    const { url, token } = loadConfig(io.env, flag(p, "url"));
    return io.client ? io.client(url, token) : new AdminClient(url, token);
  };
  const print = (value: unknown, text: string) => io.out(json ? JSON.stringify(value, null, 2) : text);

  try {
    switch (command) {
      case undefined:
      case "help":
        io.out(USAGE);
        return command ? 0 : 1;
      case "login": {
        const url = apiUrl(io.env, flag(p, "url"));
        const token = await login({ url, name: flag(p, "name"), say: io.err });
        const path = saveConfig({ url, token }, io.env);
        io.out(`Logged in to ${url}. The admin token is saved in ${path}.`);
        return 0;
      }
      case "logout": {
        try {
          await makeClient().revokeToken();
          io.out("The admin token is revoked.");
        } catch (e) {
          io.err(`Couldn't revoke the token (${(e as Error).message}); forgetting it anyway.`);
        }
        forgetConfig(io.env);
        return 0;
      }
      case "whoami": {
        const { url, token } = loadConfig(io.env, flag(p, "url"));
        const from = io.env.MISSIVE_ADMIN_TOKEN ? "MISSIVE_ADMIN_TOKEN" : configPath(io.env);
        print({ url, token: `${token.slice(0, 12)}…`, from }, `API ${url}\nToken ${token.slice(0, 12)}… from ${from}`);
        return 0;
      }
      case "domains": {
        if (sub === undefined || sub === "list") {
          const domains = await makeClient().listDomains();
          print(domains, domains.length ? domains.map((d) => `${d.name.padEnd(28)} ${d.organizationName}`).join("\n") : "No domains.");
          return 0;
        }
        if (sub === "add") {
          const [name] = need(rest, 1, "the domain");
          const added = await makeClient().addDomain(name!);
          print(added, `Hosting ${added.name} (${added.organizationName}).\nNext: ${added.next}`);
          return 0;
        }
        break;
      }
      case "groups": {
        if (sub === undefined || sub === "list") {
          const groups = await makeClient().listGroups();
          print(groups, groupLines(groups));
          return 0;
        }
        if (sub === "create") {
          const [address] = need(rest, 1, "the group's address");
          const group = await makeClient().createGroup(address!, flag(p, "name"));
          print(group, `Created ${group.address} (id ${group.id}). Add people with: missive-admin members add ${group.address} <email> --role owner`);
          return 0;
        }
        if (sub === "rename") {
          const [group] = need(rest, 1, "the group");
          const result = await makeClient().renameGroup(group!, flag(p, "name"));
          print(result, flag(p, "name") ? `Renamed ${group} to ${flag(p, "name")}.` : `Removed ${group}'s display name.`);
          return 0;
        }
        if (sub === "delete") {
          const [group] = need(rest, 1, "the group");
          if (p.flags.yes !== true) throw new UsageError(`Deleting ${group} stops its mail and can't be undone. Add --yes to delete it.`);
          const result = await makeClient().deleteGroup(group!);
          print(result, `Deleted ${group}.`);
          return 0;
        }
        break;
      }
      case "members": {
        const memberLines = (members: { email: string; role: string }[]) => members.map((m) => `  ${m.role.padEnd(9)} ${m.email}`).join("\n") || "  (no members)";
        if (sub === "add" || sub === "set") {
          const [group, person] = need(rest, 2, "the group and the person");
          const result = await makeClient().setMember(group!, person!, role(flag(p, "role") ?? rest[2]));
          print(result, `${group} now has:\n${memberLines(result.members)}`);
          return 0;
        }
        if (sub === "role") {
          const [group, person, r] = need(rest, 3, "the group, the person and the role");
          const result = await makeClient().setMember(group!, person!, role(r));
          print(result, `${group} now has:\n${memberLines(result.members)}`);
          return 0;
        }
        if (sub === "remove") {
          const [group, person] = need(rest, 2, "the group and the person");
          const result = await makeClient().removeMember(group!, person!);
          print(result, `${group} now has:\n${memberLines(result.members)}`);
          return 0;
        }
        break;
      }
      case "mcp":
        await serve(makeClient);
        return 0;
      default:
        if (p.flags.help || command === "--help") {
          io.out(USAGE);
          return 0;
        }
    }
    io.err(`Unknown command: ${p.args.join(" ")}\n\n${USAGE}`);
    return 2;
  } catch (e) {
    io.err((e as Error).message);
    return e instanceof UsageError ? 2 : 1;
  }
}

if (require.main === module) {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    process.stdout.write(`${USAGE}\n`);
  } else {
    main(process.argv.slice(2)).then((code) => (process.exitCode = code));
  }
}
