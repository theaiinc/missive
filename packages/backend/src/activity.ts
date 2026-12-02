/**
 * When something last happened that the scheduler's slower work (organizer,
 * rules, calendars, webhook retries) should follow up on: mail stored, or
 * someone changing something in the app. With nothing happening, that work
 * runs once an hour instead of every 5 minutes, so Neon can suspend the
 * database in between (it does after 5 idle minutes).
 */
let last = Date.now();

export function noteActivity(at = Date.now()): void {
  if (at > last) last = at;
}

export function lastActivity(): number {
  return last;
}

/** How long things must have been quiet before the follow-up runs (see workDue). */
export const SETTLE_MS = 60_000;

/**
 * Whether periodic work is due. After something happened since it last ran:
 * once things have been quiet for SETTLE_MS (a burst of mail is handled
 * together, and the database can suspend soon after), or `activeMs` after
 * the last run while activity goes on. With nothing happening, every `idleMs`.
 */
export function workDue(now: number, lastRun: number, activity: number, activeMs: number, idleMs: number): boolean {
  const since = now - lastRun;
  if (since >= idleMs) return true;
  if (activity <= lastRun) return false;
  return now - activity >= SETTLE_MS || since >= activeMs;
}
