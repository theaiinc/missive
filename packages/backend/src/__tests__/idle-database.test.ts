import { afterEach, describe, expect, it, vi } from "vitest";
import { PostgresService, isWrite } from "../storage/postgres.service";
import { StorageService } from "../storage/storage.service";
import { ConnectorStore } from "../connector.store";
import { inboxGained } from "../sync.service";
import { workDue } from "../activity";
import { runAsUser } from "../request-context";

vi.mock("../data-cipher", () => ({
  sealForCurrentUser: async (_aad: string, v: string) => v,
  openForOwner: async (_owner: string, _aad: string, v: string) => v,
}));
vi.mock("../identity-crypto", () => ({ addressIndex: async (_aad: string, v: string) => v }));

const U1 = { id: "11111111-1111-4111-8111-111111111111", email: "a@example.com" };
const U2 = { id: "22222222-2222-4222-8222-222222222222", email: "b@example.com" };

/** A PostgresService whose pool answers `respond` instead of a database. */
function fakeService(respond: (sql: string, params?: any[]) => any[] = () => []) {
  const pg = new PostgresService();
  const sent: string[] = [];
  const client = {
    query: vi.fn(async (sql: string, params?: any[]) => {
      sent.push(sql);
      return { rows: sql.startsWith("BEGIN") || sql === "COMMIT" ? [] : respond(sql, params) };
    }),
    release: vi.fn(),
  };
  (pg as any).pool = {
    connect: async () => client,
    query: vi.fn(async (sql: string, params?: any[]) => {
      sent.push(sql);
      return { rows: respond(sql, params) };
    }),
  };
  /** Statements sent, without the per-query transaction setup. */
  const statements = () => sent.filter((s) => !s.startsWith("BEGIN") && s !== "COMMIT");
  return { pg, statements };
}

describe("isWrite", () => {
  it("tells reads from writes", () => {
    expect(isWrite("SELECT * FROM missives")).toBe(false);
    expect(isWrite("  select 1")).toBe(false);
    expect(isWrite("WITH x AS (SELECT 1) SELECT * FROM x")).toBe(false);
    expect(isWrite("WITH x AS (UPDATE missives SET status = 'read' RETURNING id) SELECT * FROM x")).toBe(true);
    expect(isWrite("UPDATE connectors SET last_sync_at = NOW()")).toBe(true);
    expect(isWrite("INSERT INTO folders VALUES (1)")).toBe(true);
    expect(isWrite("DELETE FROM drafts")).toBe(true);
    expect(isWrite("CREATE TABLE x (id int)")).toBe(true);
  });
});

describe("PostgresService.memo", () => {
  it("answers again from memory until something is written", async () => {
    const { pg } = fakeService();
    const load = vi.fn(async () => ({ n: 1 }));
    await runAsUser(U1, () => pg.memo("k", load));
    await runAsUser(U1, () => pg.memo("k", load));
    expect(load).toHaveBeenCalledTimes(1);

    await runAsUser(U1, () => pg.query("UPDATE missives SET status = 'read'"));
    await runAsUser(U1, () => pg.memo("k", load));
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("is not changed by reads, and system writes count too", async () => {
    const { pg } = fakeService();
    const load = vi.fn(async () => 1);
    await pg.memo("k", load);
    await pg.query("SELECT 1");
    await pg.systemQuery("SELECT id FROM users");
    await pg.memo("k", load);
    expect(load).toHaveBeenCalledTimes(1);
    await pg.systemQuery("UPDATE users SET name = 'x'");
    await pg.memo("k", load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("keeps each user's answers apart", async () => {
    const { pg } = fakeService();
    const a = await runAsUser(U1, () => pg.memo("folders", async () => "one"));
    const b = await runAsUser(U2, () => pg.memo("folders", async () => "two"));
    expect([a, b]).toEqual(["one", "two"]);
  });

  it("hands each caller its own copy", async () => {
    const { pg } = fakeService();
    const first = await pg.memo("k", async () => ({ list: [1] }));
    first.list.push(2);
    expect(await pg.memo("k", async () => ({ list: [9] }))).toEqual({ list: [1] });
  });

  it("drops a read that was still running when a write finished", async () => {
    const { pg } = fakeService();
    let finish!: (v: string) => void;
    const slow = pg.memo("k", () => new Promise<string>((r) => (finish = r)));
    await pg.query("UPDATE missives SET status = 'read'");
    finish("stale");
    await slow;
    expect(await pg.memo("k", async () => "fresh")).toBe("fresh");
  });

  it("doesn't keep a failed read", async () => {
    const { pg } = fakeService();
    await expect(pg.memo("k", async () => Promise.reject(new Error("down")))).rejects.toThrow("down");
    expect(await pg.memo("k", async () => "ok")).toBe("ok");
  });
});

describe("StorageService.getRecentMissives", () => {
  it("answers 'nothing new' from memory for a later time, until something is written", async () => {
    const { pg, statements } = fakeService();
    const storage = new StorageService(pg);
    const asked = () => statements().filter((s) => s.includes("FROM missives WHERE created_at")).length;

    await runAsUser(U1, () => storage.getRecentMissives("2026-12-01T10:00:00Z", 5));
    await runAsUser(U1, () => storage.getRecentMissives("2026-12-01T10:00:30Z", 5));
    expect(asked()).toBe(1);

    // An earlier time, or another person, still asks the database.
    await runAsUser(U1, () => storage.getRecentMissives("2026-12-01T09:00:00Z", 5));
    await runAsUser(U2, () => storage.getRecentMissives("2026-12-01T10:01:00Z", 5));
    expect(asked()).toBe(3);

    await runAsUser(U1, () => pg.query("INSERT INTO missives (id) VALUES ('m1')"));
    await runAsUser(U1, () => storage.getRecentMissives("2026-12-01T10:01:00Z", 5));
    expect(asked()).toBe(4);
  });
});

describe("ConnectorStore without waking the database", () => {
  const row = (credentials: object) => ({
    id: "gmail:me", provider: "gmail", label: "Me", email: "me@example.com", status: "active", last_error: null,
    created_at: "2026-01-01T00:00:00.000Z", owner_id: U1.id, credentials: JSON.stringify(credentials), last_sync_at: null,
  });

  afterEach(() => vi.restoreAllMocks());

  it("lists accounts once while nothing is written", async () => {
    const { pg, statements } = fakeService((sql) => (sql.startsWith("SELECT * FROM connectors") ? [row({})] : []));
    const store = new ConnectorStore(pg);
    await runAsUser(U1, () => store.list("gmail"));
    await runAsUser(U1, () => store.list("gmail"));
    expect(statements().filter((s) => s.startsWith("SELECT * FROM connectors"))).toHaveLength(1);
  });

  it("keeps the check time in memory, writing it at most every few hours", async () => {
    const { pg, statements } = fakeService((sql) => (sql.startsWith("SELECT * FROM connectors") ? [row({})] : []));
    const store = new ConnectorStore(pg);
    await runAsUser(U1, () => store.updateLastSyncAt("gmail:me"));
    await runAsUser(U1, () => store.updateLastSyncAt("gmail:me"));
    await runAsUser(U1, () => store.updateLastSyncAt("gmail:me"));
    expect(statements().filter((s) => s.startsWith("UPDATE connectors SET last_sync_at"))).toHaveLength(1);
    const [listed] = await runAsUser(U1, () => store.list("gmail"));
    expect(listed!.lastSyncAt).toBeTruthy();
  });

  it("keeps a refreshed Gmail access token in memory when the refresh token didn't change", async () => {
    const { pg, statements } = fakeService((sql) =>
      sql.startsWith("SELECT * FROM connectors") ? [row({ access_token: "old", refresh_token: "r1", expiry_date: 1 })] : [],
    );
    const store = new ConnectorStore(pg);
    const refresh = vi.fn(async () => ({ credentials: { access_token: "new", expiry_date: Date.now() + 3600_000 } }));
    vi.spyOn(store, "createOAuth2Client").mockReturnValue({ setCredentials() {}, refreshAccessToken: refresh } as any);

    expect(await runAsUser(U1, () => store.getValidGmailToken("gmail:me"))).toBe("new");
    expect(await runAsUser(U1, () => store.getValidGmailToken("gmail:me"))).toBe("new");
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(statements().some((s) => s.includes("INSERT INTO connectors"))).toBe(false);
  });

  it("still saves a Gmail refresh that came back with a new refresh token", async () => {
    const { pg, statements } = fakeService((sql) =>
      sql.startsWith("SELECT * FROM connectors") || sql.includes("INSERT INTO connectors")
        ? [row({ access_token: "old", refresh_token: "r1", expiry_date: 1 })]
        : [],
    );
    const store = new ConnectorStore(pg);
    vi.spyOn(store, "createOAuth2Client").mockReturnValue({
      setCredentials() {},
      refreshAccessToken: async () => ({ credentials: { access_token: "new", refresh_token: "r2", expiry_date: Date.now() + 3600_000 } }),
    } as any);
    await runAsUser(U1, () => store.getValidGmailToken("gmail:me"));
    expect(statements().some((s) => s.includes("INSERT INTO connectors"))).toBe(true);
  });
});

describe("inboxGained", () => {
  const gmail = (data: object | Error) =>
    ({ users: { history: { list: vi.fn(async () => { if (data instanceof Error) throw data; return { data }; }) } } }) as any;

  it("is false when only reads, labels or sent mail moved the history id", async () => {
    expect(await inboxGained(gmail({ history: [{ labelsRemoved: [{ labelIds: ["UNREAD"] }] }], historyId: "9" }), "5")).toBe(false);
    expect(await inboxGained(gmail({ historyId: "9" }), "5")).toBe(false);
  });

  it("is true for new mail or mail moved back to the inbox", async () => {
    expect(await inboxGained(gmail({ history: [{ messagesAdded: [{ message: { id: "a" } }] }] }), "5")).toBe(true);
    expect(await inboxGained(gmail({ history: [{ labelsAdded: [{ labelIds: ["INBOX"] }] }] }), "5")).toBe(true);
    expect(await inboxGained(gmail({ history: [], nextPageToken: "p" }), "5")).toBe(true);
  });

  it("is true when Gmail can't say (an expired history id)", async () => {
    expect(await inboxGained(gmail(Object.assign(new Error("Not Found"), { code: 404 })), "5")).toBe(true);
  });
});

describe("workDue", () => {
  const MIN = 60_000;
  const t0 = 1_000_000_000;
  it("runs hourly when nothing happens", () => {
    expect(workDue(t0 + 10 * MIN, t0, t0 - MIN, 5 * MIN, 60 * MIN)).toBe(false);
    expect(workDue(t0 + 60 * MIN, t0, t0 - MIN, 5 * MIN, 60 * MIN)).toBe(true);
  });

  it("follows mail a minute after things went quiet", () => {
    // Mail stored 2 minutes after the last run.
    expect(workDue(t0 + 2 * MIN + 30_000, t0, t0 + 2 * MIN, 5 * MIN, 60 * MIN)).toBe(false);
    expect(workDue(t0 + 3 * MIN, t0, t0 + 2 * MIN, 5 * MIN, 60 * MIN)).toBe(true);
    // Long after the last run, it doesn't wait.
    expect(workDue(t0 + 20 * MIN, t0, t0 + 20 * MIN - 1_000, 5 * MIN, 60 * MIN)).toBe(true);
  });

  it("runs every 5 minutes while activity goes on", () => {
    // Someone has been busy in the app since the last run, up to just now.
    expect(workDue(t0 + 3 * MIN, t0, t0 + 3 * MIN - 1_000, 5 * MIN, 60 * MIN)).toBe(false);
    expect(workDue(t0 + 5 * MIN, t0, t0 + 5 * MIN - 1_000, 5 * MIN, 60 * MIN)).toBe(true);
  });
});

describe("WebhookService retry times", () => {
  it("looks once after startup, then only when a scheduled retry is due", async () => {
    const { WebhookService } = await import("../webhook.service");
    const service = new WebhookService({} as any);
    expect(service.nextRetryAt).toBe(0);
    service.takeDueRetries(1_000);
    expect(service.nextRetryAt).toBe(Number.POSITIVE_INFINITY);
    (service as any).retryTimes.push(5_000, 2_000);
    expect(service.nextRetryAt).toBe(2_000);
    // A pass at 2s sends the first; the later one is still remembered.
    service.takeDueRetries(2_000);
    expect(service.nextRetryAt).toBe(5_000);
  });
});
