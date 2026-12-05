import { AsyncLocalStorage } from "node:async_hooks";
import { ForbiddenException } from "@nestjs/common";

/** Who the current request (or background job) is acting for. */
export type RequestUser = {
  id: string;
  email: string;
  name?: string;
  /** How the request signed in: the browser session, a personal API token, or an Aegis access token (see AuthMiddleware). */
  via?: "session" | "token" | "aegis";
  /**
   * Set only inside runAsTeam: the shared team inbox this request acts for.
   * Queries then also see (and write) that team's rows, if `id` is in the
   * team's group (Postgres checks it: migration 039, missive_team_member).
   */
  teamId?: string;
};

const storage = new AsyncLocalStorage<RequestUser>();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Runs `fn` as `user`: every database query inside it only sees that user's mail. */
export function runAsUser<T>(user: RequestUser, fn: () => T): T {
  return storage.run(user, fn);
}

/**
 * Runs `fn` for the shared team inbox `teamId` (its owner principal is
 * 'team:<teamId>'), as `actingUser`: queries see that person's own rows and
 * the team's, and new rows default to the team. Row-level security only lets
 * the team's rows through when the person is a member of its group.
 *
 * With no acting user (server-side ingest after the webhook routing lookup),
 * it runs as the team principal itself. Only server code that has already
 * resolved the team from a trusted lookup may do that.
 */
export function runAsTeam<T>(teamId: string, actingUser: RequestUser | null, fn: () => T): T {
  if (!UUID.test(teamId)) throw new Error("Bad team id");
  const user: RequestUser = actingUser ? { ...actingUser, teamId } : { id: teamId, email: "", teamId };
  return storage.run(user, fn);
}

/** The team inbox the current request acts for (runAsTeam), if any. */
export function currentTeamId(): string | undefined {
  return storage.getStore()?.teamId;
}

export function requireTeamId(): string {
  const teamId = currentTeamId();
  if (!teamId) throw new Error("Not running for a team inbox");
  return teamId;
}

export function currentUser(): RequestUser | undefined {
  return storage.getStore();
}

export function requireUser(): RequestUser {
  const user = storage.getStore();
  if (!user) throw new Error("No signed-in user for this request");
  return user;
}

/**
 * The signed-in user, only when they signed in with the session cookie: for
 * things an API token must never do, such as managing API tokens.
 */
export function requireSessionUser(): RequestUser {
  const user = requireUser();
  if (user.via === "token" || user.via === "aegis") throw new ForbiddenException("This needs a signed-in session, not an API token");
  return user;
}
