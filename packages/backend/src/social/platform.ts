import type { AttemptOutcome, OutboxRow } from "./social-outbox";
import type { SocialAccountRow } from "./social-store";
import type { SocialActionKind, SocialItem, SocialPlatform } from "./social-types";

/**
 * What each platform plugs into the social inbox (Facebook in Phase 1, then
 * Messenger, Instagram, YouTube, LinkedIn, TikTok). SocialService does the
 * rest: filing, dedupe, the outbox, team state, notifications.
 */

/** An account's stored credentials (connectors.credentials, sealed for the team). */
export type Credentials = Record<string, unknown>;

export type AdapterContext = {
  account: SocialAccountRow;
  credentials: Credentials;
  /** Saves refreshed tokens (an OAuth refresh) back to the connector. */
  saveCredentials(next: Credentials): Promise<void>;
};

/** What a finished outbound action produced, so it shows at once (before or without its echo). */
export type PerformResult = { platformId?: string; filed?: SocialItem };

export interface PlatformAdapter {
  readonly platform: SocialPlatform;
  /** The actions this platform supports (the UI hides the rest). */
  readonly actions: readonly SocialActionKind[];
  /** Does one outbox action. Throws a classified error (see outcomeOf) when it fails. */
  perform(ctx: AdapterContext, row: OutboxRow, thread: { threadKey: string; authorExternalId: string | null; postId: string | null }): Promise<PerformResult>;
  /**
   * Comments or messages newer than `since`, for backfill, reconciliation
   * (missed webhooks) and polling-only platforms. `budget` caps the calls.
   */
  poll?(ctx: AdapterContext, since: Date): Promise<SocialItem[]>;
  /** How often poll runs for an active account (ms). */
  readonly pollEveryMs?: number;
  /** Platform upkeep before polling (a webhook subscription renewal, a token refresh). */
  maintain?(ctx: AdapterContext): Promise<void>;
}

/** An error a connector can be classified by: Meta, Google, LinkedIn and TikTok errors all carry `kind`. */
type Classified = { kind?: string; code?: unknown; subcode?: unknown; message?: string };

/** How an attempt ended, from what perform threw. Unknown errors count as transient (retried). */
export function outcomeOf(error: unknown): Exclude<AttemptOutcome, { ok: true }> {
  const e = (error ?? {}) as Classified;
  const kind = e.kind === "auth" || e.kind === "rate_limit" || e.kind === "policy" || e.kind === "invalid" || e.kind === "transient" ? e.kind : "transient";
  const code = e.code !== undefined ? `${String(e.code)}${e.subcode !== undefined ? `/${String(e.subcode)}` : ""}` : kind;
  return { ok: false, kind, code, message: (e.message ?? String(error)).slice(0, 300) };
}

/** A rule the inbox enforces before sending (the platform would refuse anyway, with a vaguer reason). */
export class SocialRuleError extends Error {}
