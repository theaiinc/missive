import { DataCipher, isEncryptedText, teamScope, userScope, type Scope } from "@theaiinc/missive-core";
import { currentTeamId, requireUser } from "./request-context";

/**
 * The one DataCipher for this process (MISSIVE_DATA_KEY; see core/src/crypto.ts).
 * Throws when the key is missing: email data is never written in the clear
 * as a fallback.
 */
let instance: DataCipher | undefined;
export function dataCipher(): DataCipher {
  instance ??= DataCipher.fromSecret(process.env.MISSIVE_DATA_KEY);
  return instance;
}

/**
 * Tables whose new rows belong to the team inside runAsTeam (their owner_id
 * defaults to app.team_id: migrations 039 and 040). Anything else written
 * there (a push subscription, say) still belongs to the person.
 */
export const TEAM_OWNED_TABLES: ReadonlySet<string> = new Set([
  "connectors",
  "threads",
  "missives",
  "attachments",
  "folders",
  "thread_notes",
  "social_outbox",
  "social_threads",
]);

/** The key a new row of `table` is sealed with: the team's inside runAsTeam (for team-owned tables), else the person's. */
export function scopeForWrite(table: string): Scope {
  const user = requireUser();
  return user.teamId && TEAM_OWNED_TABLES.has(table) ? teamScope(user.teamId) : userScope(user.id);
}

/**
 * The key a row owned by `ownerId` was sealed with. Team rows are only
 * readable inside runAsTeam for that team (row-level security), so a row
 * owned by the current team is the team's; any other owner is a person.
 */
export function scopeForOwner(ownerId: string): Scope {
  return ownerId === currentTeamId() ? teamScope(ownerId) : userScope(ownerId);
}

const tableOf = (aad: string) => aad.split(".")[0] ?? "";

/**
 * Encrypts `plain` for the signed-in user (or the user a background job runs
 * as); inside runAsTeam, a team-owned table's value (by the AAD's
 * "table.column") is sealed for the team instead.
 */
export function sealForCurrentUser(aad: string, plain: string): Promise<string> {
  return dataCipher().encrypt(scopeForWrite(tableOf(aad)), aad, plain);
}

/** Opens a value sealed for `ownerId` (a person, or the current team). Plaintext from before encryption is passed through. */
export async function openForOwner(ownerId: string, aad: string, value: string): Promise<string> {
  if (!isEncryptedText(value)) return value;
  return dataCipher().decrypt(scopeForOwner(ownerId), aad, value);
}

/**
 * Encrypts `plain` for the shared team inbox `teamId` (HKDF scope
 * 'team:<id>'): any member can open it, and no member's own key is involved.
 */
export function sealForTeam(teamId: string, aad: string, plain: string): Promise<string> {
  return dataCipher().encrypt(teamScope(teamId), aad, plain);
}

/** Opens a value sealed for team `teamId`. Plaintext from before encryption is passed through. */
export async function openForTeam(teamId: string, aad: string, value: string): Promise<string> {
  if (!isEncryptedText(value)) return value;
  return dataCipher().decrypt(teamScope(teamId), aad, value);
}
