/**
 * The YouTube Data API quota meter (Phase 4).
 *
 * YouTube gives a Google Cloud project 10,000 units a day, reset at midnight
 * Pacific time (developers.google.com/youtube/v3/determine_quota_cost). Reads
 * cost 1 unit, every write 50. The meter keeps each account's spend for the
 * current Pacific day in social_accounts.state (quotaDay, quotaUsed,
 * quotaLimit, and quotaBlockedUntil after Google said quotaExceeded), charges
 * before every call, and refuses a call that would go over:
 *
 * - Reads (the poller) stop RESERVE units short of the limit, so the team can
 *   still reply once polling has used its share.
 * - Writes (replies, moderation) may use the whole limit.
 * - A refusal is a rate limit that lifts at the next Pacific midnight: the
 *   poll is skipped (its cursor stays), an outbox item waits until then.
 *
 * Assumption: the quota is per Google Cloud project, so this counts per
 * account; with one channel per project (the plan) that is the same thing. If
 * several channels share a project, each meter under-counts, and Google's own
 * 403 quotaExceeded (exhausted() below) stops all of them until midnight.
 * Every call is charged, failed ones too: Google charges invalid requests at
 * least 1 unit.
 */

/** The default daily allowance (state.quotaLimit overrides it per account, e.g. after a quota increase). */
export const DEFAULT_QUOTA_LIMIT = 10_000;
/** Units the poller leaves for replies and moderation (20 writes). */
export const QUOTA_RESERVE = 1_000;

/** Cost of each call we make, in units (determine_quota_cost). */
export const QUOTA_COST = {
  "channels.list": 1,
  "videos.list": 1,
  "commentThreads.list": 1,
  "comments.list": 1,
  "comments.insert": 50,
  "commentThreads.insert": 50,
  "comments.setModerationStatus": 50,
  "comments.delete": 50,
} as const;
export type QuotaMethod = keyof typeof QUOTA_COST;

export type QuotaState = { quotaDay?: string; quotaUsed?: number; quotaLimit?: number; quotaBlockedUntil?: string };

const PACIFIC = "America/Los_Angeles";
const dayFormat = new Intl.DateTimeFormat("en-CA", { timeZone: PACIFIC, year: "numeric", month: "2-digit", day: "2-digit" });
const partsFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: PACIFIC,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

/** The Pacific calendar day of an instant, "YYYY-MM-DD" (the quota's day). */
export function pacificDay(now: number): string {
  return dayFormat.format(new Date(now));
}

/** How far Pacific wall-clock time is from UTC at an instant (ms; -8 h or -7 h). */
function pacificOffset(at: number): number {
  const p = Object.fromEntries(partsFormat.formatToParts(new Date(at)).map((x) => [x.type, x.value]));
  const wall = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return wall - Math.floor(at / 1000) * 1000;
}

/** The instant the next Pacific day starts (when the quota resets). */
export function nextPacificMidnight(now: number): number {
  const [y, m, d] = pacificDay(now).split("-").map(Number) as [number, number, number];
  const wallMidnight = Date.UTC(y, m - 1, d + 1);
  // DST changes at 02:00, so midnight is never skipped or doubled: two passes settle the offset.
  let at = wallMidnight - pacificOffset(wallMidnight);
  at = wallMidnight - pacificOffset(at);
  return at;
}

/** The quota ran out (ours or Google's): retried no earlier than `retryAt`. A rate limit to the outbox and poller. */
export class QuotaRefusedError extends Error {
  readonly kind = "rate_limit" as const;
  readonly code = "quota";
  /** For Argus: a quota refusal is a rate limit. */
  readonly status = 429;
  constructor(
    message: string,
    readonly retryAt: number,
  ) {
    super(message);
    this.name = "QuotaRefusedError";
  }
}

/** Where an account stands today: used, limit, and whether calls are refused until a time. */
export function quotaToday(state: QuotaState, now: number): { day: string; used: number; limit: number; blockedUntil: number | null } {
  const day = pacificDay(now);
  const limit = typeof state.quotaLimit === "number" && state.quotaLimit > 0 ? state.quotaLimit : DEFAULT_QUOTA_LIMIT;
  const used = state.quotaDay === day && typeof state.quotaUsed === "number" ? state.quotaUsed : 0;
  const blocked = state.quotaBlockedUntil ? Date.parse(state.quotaBlockedUntil) : NaN;
  return { day, used, limit, blockedUntil: Number.isFinite(blocked) && blocked > now ? blocked : null };
}

/**
 * Charges `units` for one call, or refuses it. Returns the state keys to
 * write (a new day starts from 0). `write`: a reply or moderation, which may
 * use the reserve; a read stops `reserve` short of the limit.
 */
export function chargeQuota(state: QuotaState, units: number, now: number, opts: { write: boolean; reserve?: number }): Required<Pick<QuotaState, "quotaDay" | "quotaUsed" | "quotaLimit">> {
  const q = quotaToday(state, now);
  if (q.blockedUntil) throw new QuotaRefusedError("YouTube's daily quota is used up; it resets at midnight Pacific time", q.blockedUntil);
  const reserve = opts.write ? 0 : Math.min(opts.reserve ?? QUOTA_RESERVE, q.limit);
  if (q.used + units > q.limit - reserve) {
    throw new QuotaRefusedError(
      opts.write
        ? `YouTube's daily quota is used up (${q.used} of ${q.limit} units); it resets at midnight Pacific time`
        : `Polling paused: YouTube quota ${q.used} of ${q.limit} units used, the rest is kept for replies until midnight Pacific time`,
      nextPacificMidnight(now),
    );
  }
  return { quotaDay: q.day, quotaUsed: q.used + units, quotaLimit: q.limit };
}

/** Google answered 403 quotaExceeded: count the day as spent and stop calling until the next Pacific midnight. */
export function exhaustedQuota(state: QuotaState, now: number): Required<Pick<QuotaState, "quotaDay" | "quotaUsed" | "quotaLimit" | "quotaBlockedUntil">> {
  const q = quotaToday(state, now);
  return { quotaDay: q.day, quotaUsed: Math.max(q.used, q.limit), quotaLimit: q.limit, quotaBlockedUntil: new Date(nextPacificMidnight(now)).toISOString() };
}
