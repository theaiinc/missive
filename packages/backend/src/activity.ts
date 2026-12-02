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

/**
 * Whether periodic work is due: every `activeMs` while something happened
 * since it last ran, else every `idleMs`.
 */
export function workDue(now: number, lastRun: number, activity: number, activeMs: number, idleMs: number): boolean {
  const since = now - lastRun;
  if (since >= idleMs) return true;
  return since >= activeMs && activity > lastRun;
}
