import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BadRequestException, Logger } from "@nestjs/common";
import type { Missive, Rule } from "@theaiinc/missive-core";
import {
  MAX_WEBHOOK_ATTEMPTS,
  MAX_WEBHOOK_RAW_BYTES,
  nextWebhookAttempt,
  resolveWebhook,
  validateRuleActions,
  webhookBody,
  webhookHeaders,
  webhookSignature,
  withoutWebhooks,
} from "../rule-webhook";
import { WebhookService } from "../webhook.service";
import { RuleService } from "../rule.service";

const requireUser = vi.hoisted(() => vi.fn(() => ({ id: "11111111-1111-4111-8111-111111111111", email: "" })));
vi.mock("../request-context", () => ({ requireUser, currentUser: requireUser, currentTeamId: () => undefined }));

const ORIGIN = "https://llm.valefront.com";
const URL_ = `${ORIGIN}/api/missive/worldfirst`;
const SECRET = "whsec_test";

beforeAll(() => {
  process.env.MISSIVE_DATA_KEY ??= "test-key-0123456789abcdef0123456789abcdef";
});
beforeEach(() => {
  process.env.RULE_WEBHOOK_TARGETS = JSON.stringify({ [ORIGIN]: "RULE_WEBHOOK_SECRET_TEST" });
  process.env.RULE_WEBHOOK_SECRET_TEST = SECRET;
});
afterEach(() => {
  delete process.env.RULE_WEBHOOK_TARGETS;
  delete process.env.RULE_WEBHOOK_SECRET_TEST;
  vi.restoreAllMocks();
});

describe("signing", () => {
  it("matches a known HMAC-SHA256 vector over '<timestamp>.<body>'", () => {
    const body = webhookBody({
      missiveId: "m_1",
      accountEmail: "pay@example.com",
      receivedAt: "2026-11-30T00:00:00.000Z",
      raw: Buffer.from("Hello"),
    });
    expect(body).toBe('{"missiveId":"m_1","accountEmail":"pay@example.com","receivedAt":"2026-11-30T00:00:00.000Z","raw":"SGVsbG8="}');
    // printf '%s' '1700000000.<body>' | openssl dgst -sha256 -hmac whsec_test
    expect(webhookSignature(SECRET, 1700000000, body)).toBe("v1=493d6120b3ffb1b134932f47f9018a5fb8bbfcc9218e7ba24258f67bfa4af364");
  });

  it("signs each attempt with the current unix time", () => {
    const h = webhookHeaders(SECRET, "{}", 1_700_000_000_999);
    expect(h["x-missive-timestamp"]).toBe("1700000000");
    expect(h["x-missive-signature"]).toBe(webhookSignature(SECRET, 1700000000, "{}"));
    expect(h["content-type"]).toBe("application/json");
  });
});

describe("allowlist", () => {
  it("allows an https URL on an allowlisted origin with its secret", () => {
    const r = resolveWebhook(URL_);
    expect(r.ok && r.secret).toBe(SECRET);
  });

  it("rejects other origins, http, credentials in the URL and a missing secret", () => {
    expect(resolveWebhook("https://evil.example.com/hook")).toMatchObject({ ok: false, error: expect.stringContaining("isn't an allowed") });
    expect(resolveWebhook("http://llm.valefront.com/hook")).toMatchObject({ ok: false, error: expect.stringContaining("https") });
    expect(resolveWebhook("https://u:p@llm.valefront.com/hook")).toMatchObject({ ok: false });
    expect(resolveWebhook("https://llm.valefront.com:8443/hook")).toMatchObject({ ok: false });
    expect(resolveWebhook(undefined)).toMatchObject({ ok: false });
    delete process.env.RULE_WEBHOOK_SECRET_TEST;
    expect(resolveWebhook(URL_)).toMatchObject({ ok: false, error: expect.stringContaining("no secret") });
    process.env.RULE_WEBHOOK_TARGETS = "not json";
    expect(resolveWebhook(URL_)).toMatchObject({ ok: false });
  });

  it("only checks webhook actions", () => {
    expect(validateRuleActions([{ type: "archive" }])).toBeNull();
    expect(validateRuleActions([{ type: "webhook", params: { url: "https://evil.example.com" } }])).toMatch(/isn't an allowed/);
  });

  it("refuses to create or update a rule with a webhook that isn't allowed, before touching the database", async () => {
    const pg = { query: vi.fn() };
    const rules = new RuleService(pg as never);
    const bad = { name: "x", conditions: [], actions: [{ type: "webhook" as const, params: { url: "https://evil.example.com/x" } }] };
    await expect(rules.create(bad)).rejects.toBeInstanceOf(BadRequestException);
    await expect(rules.update("rule_1", { actions: bad.actions })).rejects.toBeInstanceOf(BadRequestException);
    expect(pg.query).not.toHaveBeenCalled();
  });

  it("never lets an AI proposal carry a webhook", () => {
    expect(withoutWebhooks([{ type: "webhook" }, { type: "label" }])).toEqual([{ type: "label" }]);
  });
});

describe("retry scheduling", () => {
  it("backs off 1m, 5m, 30m, 2h and gives up after the 5th attempt", () => {
    const now = 1_000_000;
    expect([1, 2, 3, 4].map((n) => nextWebhookAttempt(n, now)!.getTime() - now)).toEqual([60_000, 300_000, 1_800_000, 7_200_000]);
    expect(nextWebhookAttempt(MAX_WEBHOOK_ATTEMPTS, now)).toBeNull();
  });
});

// ── WebhookService against a fake database ──

const RULE: Rule = {
  id: "rule_1",
  name: "WorldFirst",
  enabled: true,
  conditions: [],
  actions: [{ type: "webhook", params: { url: URL_ } }],
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
};
const missive = (over: Partial<Missive> = {}): Missive => ({
  id: "m_1",
  threadId: "t_1",
  channel: "email",
  direction: "inbound",
  provider: "missive",
  providerMessageId: "x",
  body: "",
  from: { address: "noreply@worldfirst.com" },
  to: [],
  status: "unread",
  accountEmail: "pay@example.com",
  receivedAt: "2026-11-30T00:00:00.000Z",
  createdAt: "2026-11-30T00:00:05.000Z",
  updatedAt: "2026-11-30T00:00:05.000Z",
  ...over,
});

/** A webhook_deliveries table in memory, enough for WebhookService's queries. */
function fakeDb() {
  const rows: any[] = [];
  const rulesExist = new Set(["rule_1"]);
  const query = vi.fn(async (sql: string, p: any[] = []) => {
    if (sql.startsWith("SELECT 1 FROM webhook_deliveries")) return { rows: rows.filter((r) => r.rule_id === p[0] && r.missive_id === p[1]) };
    if (sql.includes("INSERT INTO webhook_deliveries")) {
      if (rows.some((r) => r.rule_id === p[0] && r.missive_id === p[1])) return { rows: [] };
      const row = { id: `d${rows.length + 1}`, rule_id: p[0], missive_id: p[1], url: p[2], account_email: p[3], received_at: p[4], raw: p[5], status: "pending", attempts: 0, next_attempt_at: new Date(0) };
      rows.push(row);
      return { rows: [{ id: row.id }] };
    }
    if (sql.includes("SET locked_until = NOW()")) {
      const r = rows.find((x) => x.id === p[0] && x.status === "pending" && x.next_attempt_at.getTime() <= Date.now() && !x.locked);
      if (!r) return { rows: [] };
      r.locked = true;
      return { rows: [{ ...r }] };
    }
    if (sql.startsWith("SELECT 1 FROM rules")) return { rows: rulesExist.has(p[0]) ? [{}] : [] };
    const r = rows.find((x) => x.id === p[0]);
    if (r && sql.includes("SET status = 'delivered'")) Object.assign(r, { status: "delivered", attempts: p[1], last_status: p[2], raw: null, locked: false });
    else if (r && sql.includes("SET status = 'failed'")) Object.assign(r, { status: "failed", attempts: p[1], raw: null, locked: false });
    else if (r && sql.includes("next_attempt_at = $5")) Object.assign(r, { attempts: p[1], next_attempt_at: new Date(p[4]), locked: false });
    else if (r && sql.includes("SET status = $2")) Object.assign(r, { status: p[1], raw: null, locked: false });
    return { rows: [] };
  });
  return { rows, rulesExist, query };
}

// The first attempt runs in the background; give it time to finish.
const flush = () => new Promise((r) => setTimeout(r, 50));

describe("WebhookService", () => {
  let db: ReturnType<typeof fakeDb>;
  let service: WebhookService;
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    db = fakeDb();
    service = new WebhookService(db as never);
    fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("sends the raw message as received, signed, with the server's received time", async () => {
    const raw = Buffer.from("DKIM-Signature: v=1; a=rsa-sha256\r\nSubject: Payment received\r\n\r\nbody\r\n");
    await service.enqueue(RULE, URL_, missive(), raw);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe(URL_);
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("manual");
    const body = JSON.parse(init.body);
    expect(body).toEqual({ missiveId: "m_1", accountEmail: "pay@example.com", receivedAt: "2026-11-30T00:00:05.000Z", raw: raw.toString("base64") });
    expect(Buffer.from(body.raw, "base64").equals(raw)).toBe(true);
    expect(init.headers["x-missive-signature"]).toBe(webhookSignature(SECRET, init.headers["x-missive-timestamp"], init.body));
    expect(db.rows[0]).toMatchObject({ status: "delivered", attempts: 1, raw: null });
    // Stored encrypted, never in the clear.
    expect(String(db.query.mock.calls.find((c) => String(c[0]).includes("INSERT"))![1]![5])).not.toContain(raw.toString("base64"));
  });

  it("queues each message once per rule, however often the rule matches it again", async () => {
    await service.enqueue(RULE, URL_, missive(), Buffer.from("a"));
    await flush();
    await service.enqueue(RULE, URL_, missive(), Buffer.from("a"));
    await flush();
    expect(db.rows).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Another rule is its own delivery.
    db.rulesExist.add("rule_2");
    await service.enqueue({ ...RULE, id: "rule_2" }, URL_, missive(), Buffer.from("a"));
    await flush();
    expect(db.rows).toHaveLength(2);
  });

  it("doesn't fetch the raw message again for a message already queued", async () => {
    const source = vi.fn(async () => Buffer.from("raw"));
    await service.enqueue(RULE, URL_, missive({ provider: "gmail" }), source);
    await service.enqueue(RULE, URL_, missive({ provider: "gmail" }), source);
    expect(source).toHaveBeenCalledTimes(1);
  });

  it("skips (and logs) when the raw message isn't available, never sending without it", async () => {
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    await service.enqueue(RULE, URL_, missive({ provider: "outlook" }));
    await service.enqueue(RULE, URL_, missive({ id: "m_2" }), async () => null);
    await flush();
    expect(db.rows).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
      expect.stringContaining("raw message isn't available for outlook mail"),
      expect.stringContaining("raw message isn't available for missive mail"),
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("pay@example.com");
  });

  it("uses a registered resolver for stored mail (Gmail) when no raw is given", async () => {
    service.registerRawResolver("gmail", async () => Buffer.from("from gmail"));
    await service.enqueue(RULE, URL_, missive({ provider: "gmail" }));
    await flush();
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body).raw).toBe(Buffer.from("from gmail").toString("base64"));
  });

  it("skips raw messages over 5 MB, mail older than the rule, outbound mail and targets that aren't allowed", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    await service.enqueue(RULE, URL_, missive(), Buffer.alloc(MAX_WEBHOOK_RAW_BYTES + 1));
    await service.enqueue(RULE, URL_, missive({ id: "m_old", createdAt: "2026-10-01T00:00:00.000Z", receivedAt: "2026-10-01T00:00:00.000Z" }), Buffer.from("a"));
    await service.enqueue(RULE, URL_, missive({ id: "m_out", direction: "outbound" }), Buffer.from("a"));
    await service.enqueue(RULE, "https://evil.example.com/x", missive({ id: "m_evil" }), Buffer.from("a"));
    await flush();
    expect(db.rows).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("retries a failed delivery with backoff and a fresh signature, then gives up after 5 attempts", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    fetchMock.mockImplementation(async () => new Response("no", { status: 503 }));
    await service.enqueue(RULE, URL_, missive(), Buffer.from("a"));
    await flush();
    const row = db.rows[0];
    expect(row).toMatchObject({ status: "pending", attempts: 1 });
    const wait = row.next_attempt_at.getTime() - Date.now();
    expect(wait).toBeGreaterThan(55_000);
    expect(wait).toBeLessThanOrEqual(60_000);
    // Not due yet: nothing is sent.
    expect(await service.attempt(row.id)).toBe("busy");

    fetchMock.mockImplementationOnce(async () => {
      throw new TypeError("fetch failed");
    });
    for (let n = 2; n <= MAX_WEBHOOK_ATTEMPTS; n++) {
      row.next_attempt_at = new Date(0);
      service.takeDueRetries(Number.MAX_SAFE_INTEGER); // the test makes it due early; a pass then takes it
      expect(await service.attempt(row.id)).toBe(n < MAX_WEBHOOK_ATTEMPTS ? "retry" : "failed");
      // The scheduler is told when to look again (it doesn't ask the database every minute).
      if (n < MAX_WEBHOOK_ATTEMPTS) expect(service.nextRetryAt).toBe(row.next_attempt_at.getTime());
      else expect(service.nextRetryAt).toBe(Number.POSITIVE_INFINITY);
    }
    expect(row).toMatchObject({ status: "failed", attempts: MAX_WEBHOOK_ATTEMPTS, raw: null });
    expect(fetchMock).toHaveBeenCalledTimes(MAX_WEBHOOK_ATTEMPTS);
  });

  it("stops a pending delivery whose rule was deleted", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    fetchMock.mockImplementation(async () => new Response("no", { status: 500 }));
    await service.enqueue(RULE, URL_, missive(), Buffer.from("a"));
    await flush();
    db.rulesExist.delete("rule_1");
    db.rows[0].next_attempt_at = new Date(0);
    expect(await service.attempt(db.rows[0].id)).toBe("cancelled");
    expect(db.rows[0]).toMatchObject({ status: "cancelled", raw: null });
  });
});
