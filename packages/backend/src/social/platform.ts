import { HttpException } from "@nestjs/common";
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
  /**
   * Read-modify-write of the account's state (social_accounts.state), atomic
   * against other writers (the poller and the outbox can run at once): `update`
   * gets the current state and returns the keys to change (or null for none),
   * and may throw to refuse (nothing is written). Resolves to the state after.
   * The YouTube quota meter lives here.
   */
  updateState(update: (state: Record<string, unknown>) => Record<string, unknown> | null): Promise<Record<string, unknown>>;
  /** Records the account's webhook subscription (social_accounts.subscribed_at / webhook_expires_at): LinkedIn's expires. */
  setWebhookExpiry?(subscribedAt: Date | null, expiresAt: Date | null): Promise<void>;
};

/** What perform knows about the thread an action is in (rules like the Messenger window are checked again at send time). */
export type ThreadInfo = {
  threadKey: string;
  authorExternalId: string | null;
  authorName?: string | null;
  postId: string | null;
  /** When the other side last wrote (the Messenger 24 h / 7 d window). */
  lastInboundAt?: string | null;
  privateReplyAt?: string | null;
};

/** What a finished outbound action produced, so it shows at once (before or without its echo). */
export type PerformResult = { platformId?: string; filed?: SocialItem };

export interface PlatformAdapter {
  readonly platform: SocialPlatform;
  /** The actions this platform supports (the UI hides the rest). */
  readonly actions: readonly SocialActionKind[];
  /** Does one outbox action. Throws a classified error (see outcomeOf) when it fails. */
  perform(ctx: AdapterContext, row: OutboxRow, thread: ThreadInfo): Promise<PerformResult>;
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
type Classified = { kind?: string; code?: unknown; subcode?: unknown; message?: string; retryAt?: unknown };

/** How an attempt ended, from what perform threw. Unknown errors count as transient (retried). */
export function outcomeOf(error: unknown): Exclude<AttemptOutcome, { ok: true }> {
  const e = (error ?? {}) as Classified;
  const kind = e.kind === "auth" || e.kind === "rate_limit" || e.kind === "policy" || e.kind === "invalid" || e.kind === "transient" ? e.kind : "transient";
  const code = e.code !== undefined ? `${String(e.code)}${e.subcode !== undefined ? `/${String(e.subcode)}` : ""}` : kind;
  const message = (e.message ?? String(error)).slice(0, 300);
  // A rate limit that knows when it lifts (YouTube's daily quota: the next Pacific midnight).
  const retryAt = kind === "rate_limit" && typeof e.retryAt === "number" && Number.isFinite(e.retryAt) ? e.retryAt : undefined;
  return retryAt !== undefined ? { ok: false, kind, code, message, retryAt } : { ok: false, kind, code, message };
}

/**
 * A rule the inbox enforces before sending (the platform would refuse anyway,
 * with a vaguer reason). Thrown while queuing, it refuses the request (422)
 * and nothing is queued; thrown while sending, the item is blocked, never retried.
 */
export class SocialRuleError extends HttpException {
  constructor(message: string) {
    super(message, 422);
    this.name = "SocialRuleError";
  }
}
