import { describe, expect, it } from "vitest";
import { outcomeOf } from "../social/platform";
import { nextOutboxStep } from "../social/social-outbox";
import { chargeQuota, DEFAULT_QUOTA_LIMIT, exhaustedQuota, nextPacificMidnight, pacificDay, QUOTA_COST, QUOTA_RESERVE, QuotaRefusedError, quotaToday } from "../social/youtube-quota";

// 2026-12-05 12:00 UTC is 04:00 PST (UTC-8) on Dec 5.
const NOW = Date.parse("2026-12-05T12:00:00Z");

describe("the Pacific day", () => {
  it("is the calendar day in Los Angeles, not UTC", () => {
    expect(pacificDay(NOW)).toBe("2026-12-05");
    // 07:59 UTC on Dec 5 is still Dec 4 in PST; 08:00 UTC is Pacific midnight.
    expect(pacificDay(Date.parse("2026-12-05T07:59:59Z"))).toBe("2026-12-04");
    expect(pacificDay(Date.parse("2026-12-05T08:00:00Z"))).toBe("2026-12-05");
    // Summer: PDT is UTC-7.
    expect(pacificDay(Date.parse("2026-07-01T06:59:00Z"))).toBe("2026-06-30");
    expect(pacificDay(Date.parse("2026-07-01T07:00:00Z"))).toBe("2026-07-01");
  });

  it("resets at the next Pacific midnight, in winter and summer and across the DST changes", () => {
    expect(new Date(nextPacificMidnight(NOW)).toISOString()).toBe("2026-12-06T08:00:00.000Z");
    expect(new Date(nextPacificMidnight(Date.parse("2026-07-01T12:00:00Z"))).toISOString()).toBe("2026-07-02T07:00:00.000Z");
    // 2026-03-08: clocks spring forward at 02:00 PST; the day before ends at midnight PST, the day of at midnight PDT.
    expect(new Date(nextPacificMidnight(Date.parse("2026-03-07T20:00:00Z"))).toISOString()).toBe("2026-03-08T08:00:00.000Z");
    expect(new Date(nextPacificMidnight(Date.parse("2026-03-08T20:00:00Z"))).toISOString()).toBe("2026-03-09T07:00:00.000Z");
    // 2026-11-01: back to PST.
    expect(new Date(nextPacificMidnight(Date.parse("2026-11-01T20:00:00Z"))).toISOString()).toBe("2026-11-02T08:00:00.000Z");
    // Exactly at midnight: the one after.
    expect(new Date(nextPacificMidnight(Date.parse("2026-12-05T08:00:00Z"))).toISOString()).toBe("2026-12-06T08:00:00.000Z");
  });
});

describe("the quota meter", () => {
  it("charges each call and starts a new day from zero", () => {
    expect(chargeQuota({}, 1, NOW, { write: false })).toEqual({ quotaDay: "2026-12-05", quotaUsed: 1, quotaLimit: DEFAULT_QUOTA_LIMIT });
    expect(chargeQuota({ quotaDay: "2026-12-05", quotaUsed: 120, quotaLimit: 10_000 }, QUOTA_COST["comments.insert"], NOW, { write: true })).toEqual({ quotaDay: "2026-12-05", quotaUsed: 170, quotaLimit: 10_000 });
    // Yesterday's (Pacific) spend doesn't count: 07:59 UTC was still Dec 4 there.
    const yesterday = { quotaDay: pacificDay(Date.parse("2026-12-05T07:59:00Z")), quotaUsed: 9_999, quotaLimit: 10_000 };
    expect(chargeQuota(yesterday, 1, Date.parse("2026-12-05T08:00:01Z"), { write: false })).toEqual({ quotaDay: "2026-12-05", quotaUsed: 1, quotaLimit: 10_000 });
    expect(quotaToday(yesterday, NOW)).toMatchObject({ used: 0, limit: 10_000, blockedUntil: null });
  });

  it("keeps a per-account limit (a granted quota increase)", () => {
    expect(chargeQuota({ quotaLimit: 50_000, quotaDay: "2026-12-05", quotaUsed: 20_000 }, 1, NOW, { write: false }).quotaUsed).toBe(20_001);
  });

  it("stops reads short of the limit, keeping the reserve for replies", () => {
    const state = { quotaDay: "2026-12-05", quotaUsed: DEFAULT_QUOTA_LIMIT - QUOTA_RESERVE, quotaLimit: DEFAULT_QUOTA_LIMIT };
    expect(() => chargeQuota(state, 1, NOW, { write: false })).toThrow(QuotaRefusedError);
    expect(chargeQuota({ ...state, quotaUsed: state.quotaUsed - 1 }, 1, NOW, { write: false }).quotaUsed).toBe(DEFAULT_QUOTA_LIMIT - QUOTA_RESERVE);
    // A reply may use the reserve.
    expect(chargeQuota(state, 50, NOW, { write: true }).quotaUsed).toBe(DEFAULT_QUOTA_LIMIT - QUOTA_RESERVE + 50);
  });

  it("refuses a write that would go over the limit, until the next Pacific midnight", () => {
    const state = { quotaDay: "2026-12-05", quotaUsed: 9_960, quotaLimit: 10_000 };
    let refused: unknown;
    try {
      chargeQuota(state, 50, NOW, { write: true });
    } catch (e) {
      refused = e;
    }
    expect(refused).toBeInstanceOf(QuotaRefusedError);
    expect(refused).toMatchObject({ kind: "rate_limit", code: "quota", status: 429, retryAt: Date.parse("2026-12-06T08:00:00Z") });
    // Landing exactly on the limit is fine.
    expect(chargeQuota({ ...state, quotaUsed: 9_950 }, 50, NOW, { write: true }).quotaUsed).toBe(10_000);
  });

  it("after Google's quotaExceeded, counts the day spent and refuses everything until midnight", () => {
    const after = exhaustedQuota({ quotaDay: "2026-12-05", quotaUsed: 300 }, NOW);
    expect(after).toEqual({ quotaDay: "2026-12-05", quotaUsed: DEFAULT_QUOTA_LIMIT, quotaLimit: DEFAULT_QUOTA_LIMIT, quotaBlockedUntil: "2026-12-06T08:00:00.000Z" });
    expect(() => chargeQuota(after, 50, NOW, { write: true })).toThrow(/resets at midnight Pacific/);
    // The block lifts at midnight with the new day.
    expect(chargeQuota(after, 1, Date.parse("2026-12-06T08:00:01Z"), { write: false })).toEqual({ quotaDay: "2026-12-06", quotaUsed: 1, quotaLimit: DEFAULT_QUOTA_LIMIT });
  });

  it("makes the outbox wait for the quota to come back instead of burning its retries", () => {
    const refused = new QuotaRefusedError("used up", Date.parse("2026-12-06T08:00:00Z"));
    const outcome = outcomeOf(refused);
    expect(outcome).toEqual({ ok: false, kind: "rate_limit", code: "quota", message: "used up", retryAt: Date.parse("2026-12-06T08:00:00Z") });
    expect(nextOutboxStep(outcome, 1, NOW)).toEqual({ state: "pending", nextAttemptAt: new Date("2026-12-06T08:00:00Z") });
    // A plain rate limit keeps the usual backoff.
    expect(nextOutboxStep({ ok: false, kind: "rate_limit", message: "busy" }, 1, NOW)).toEqual({ state: "pending", nextAttemptAt: new Date(NOW + 60_000) });
  });
});
