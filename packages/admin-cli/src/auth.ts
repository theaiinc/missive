import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_URL } from "./client";

/**
 * Where the admin token comes from, in order:
 *   1. MISSIVE_ADMIN_TOKEN (e.g. injected by Arcana, so it never sits in a file);
 *   2. the file `missive-admin login` writes (~/.config/missive/admin.json, mode 0600).
 * The API is MISSIVE_URL, else the one saved at login, else missive.theaiinc.com.
 * There is no password anywhere: login is the browser's Aegis sign-in.
 */
export type Config = { url: string; token: string };

/** The loopback port the server's grant page accepts for an admin token (backend auth/api-token-grant.ts ADMIN_CLI_PORTS). */
export const LOGIN_PORT = 51825;
export const LOGIN_CALLBACK = `http://127.0.0.1:${LOGIN_PORT}/callback`;
const TOKEN = /^msv_[A-Za-z0-9_-]{43}$/;

export const configPath = (env: NodeJS.ProcessEnv = process.env) =>
  env.MISSIVE_ADMIN_CONFIG ?? join(env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "missive", "admin.json");

function readSaved(env: NodeJS.ProcessEnv): Partial<Config> {
  try {
    const saved = JSON.parse(readFileSync(configPath(env), "utf8"));
    return { url: typeof saved.url === "string" ? saved.url : undefined, token: typeof saved.token === "string" ? saved.token : undefined };
  } catch {
    return {};
  }
}

export function apiUrl(env: NodeJS.ProcessEnv = process.env, flag?: string): string {
  return (flag ?? env.MISSIVE_URL ?? readSaved(env).url ?? DEFAULT_URL).replace(/\/+$/, "");
}

/** The URL and token to call the API with; throws a message saying how to log in when there's no token. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, urlFlag?: string): Config {
  const token = env.MISSIVE_ADMIN_TOKEN ?? readSaved(env).token;
  if (!token) throw new Error("Not logged in. Run `missive-admin login` (or set MISSIVE_ADMIN_TOKEN).");
  if (!TOKEN.test(token)) throw new Error("The admin token isn't a Missive API token (msv_…). Run `missive-admin login` again.");
  return { url: apiUrl(env, urlFlag), token };
}

export function saveConfig(config: Config, env: NodeJS.ProcessEnv = process.env): string {
  const path = configPath(env);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

export function forgetConfig(env: NodeJS.ProcessEnv = process.env): void {
  rmSync(configPath(env), { force: true });
}

/** The grant page that asks the signed-in admin to allow an admin token for this computer. */
export function grantUrl(url: string, state: string, name = "Missive admin CLI"): string {
  const q = new URLSearchParams({ callback: LOGIN_CALLBACK, state, scope: "admin", name });
  return `${url.replace(/\/+$/, "")}/api/v1/api-tokens/grant?${q}`;
}

/**
 * The page at the loopback callback. The token arrives in the URL fragment,
 * which the browser never sends to a server; this page hands it to the
 * listener below (same origin) and is the only thing that reads it.
 */
const CALLBACK_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>missive-admin</title></head>
<body style="font:15px system-ui;margin:48px auto;max-width:420px"><p id="m">Finishing sign-in…</p><script>
const f = new URLSearchParams(location.hash.slice(1));
history.replaceState(null, "", location.pathname);
fetch("/done", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: f.get("token"), state: f.get("state"), error: f.get("error") }) })
  .then((r) => r.text()).then((t) => { document.getElementById("m").textContent = t; });
</script></body></html>`;

export type LoginOptions = {
  url: string;
  name?: string;
  /** Opens the page in a browser; defaults to the system's. */
  open?: (url: string) => void;
  /** Told the URL, in case no browser opens. */
  say?: (line: string) => void;
  timeoutMs?: number;
  port?: number;
};

/** Signs in through the browser (Aegis) and resolves with an admin token. */
export function login(opts: LoginOptions): Promise<string> {
  const state = randomBytes(24).toString("base64url");
  const target = grantUrl(opts.url, state, opts.name);
  return new Promise((resolve, reject) => {
    let server: Server;
    const timer = setTimeout(() => finish(new Error("Timed out waiting for the browser. Run `missive-admin login` again.")), opts.timeoutMs ?? 5 * 60_000);
    const finish = (error: Error | null, token?: string) => {
      clearTimeout(timer);
      server.close();
      if (error) reject(error);
      else resolve(token!);
    };
    server = createServer((req, res) => {
      const path = (req.url ?? "").split("?")[0];
      if (req.method === "GET" && path === "/callback") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }).end(CALLBACK_PAGE);
        return;
      }
      if (req.method === "POST" && path === "/done") {
        // Only this page's own fetch: a simple cross-site form can't send JSON with this content type.
        if (!(req.headers["content-type"] ?? "").startsWith("application/json") || (req.headers.origin && req.headers.origin !== `http://127.0.0.1:${opts.port ?? LOGIN_PORT}`)) {
          res.writeHead(403).end("Forbidden");
          return;
        }
        let body = "";
        req.on("data", (c) => (body = (body + c).slice(0, 4096)));
        req.on("end", () => {
          let got: { token?: string | null; state?: string | null; error?: string | null } = {};
          try {
            got = JSON.parse(body);
          } catch {}
          if (got.state !== state) {
            res.writeHead(400).end("This sign-in didn't come from this missive-admin login. Run it again.");
            return;
          }
          if (got.error || !got.token || !TOKEN.test(got.token)) {
            res.writeHead(200).end("Not allowed. You can close this tab.");
            finish(new Error(got.error === "access_denied" ? "Denied in the browser." : "The browser didn't send a token."));
            return;
          }
          res.writeHead(200).end("Signed in. You can close this tab and go back to the terminal.");
          finish(null, got.token);
        });
        return;
      }
      res.writeHead(404).end();
    });
    server.on("error", (e: NodeJS.ErrnoException) =>
      finish(e.code === "EADDRINUSE" ? new Error(`Port ${opts.port ?? LOGIN_PORT} is busy: is another missive-admin login running?`) : e),
    );
    server.listen(opts.port ?? LOGIN_PORT, "127.0.0.1", () => {
      (opts.say ?? ((l) => process.stderr.write(`${l}\n`)))(`Opening ${target}\nSign in and click Allow. If no browser opens, open that link yourself.`);
      (opts.open ?? openBrowser)(target);
    });
  });
}

export function openBrowser(url: string): void {
  const [cmd, args] =
    process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  try {
    spawn(cmd, args as string[], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  } catch {
    // The link was printed; the person can open it.
  }
}
