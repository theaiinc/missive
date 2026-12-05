import { createHash } from "node:crypto";
import { forwardRef, Inject, Injectable, Logger } from "@nestjs/common";
import { PostgresService } from "../storage/postgres.service";
import { runAsTeam } from "../request-context";
import { safeError } from "../log-safe";
import { SocialStore } from "./social-store";
import { SocialService } from "./social.service";
import type { SocialPlatform } from "./social-types";
import { LinkedInEventError, parseLinkedInEvent } from "./linkedin-normalize";
import { parseTikTokEvent, TikTokEventError, tiktokEventKey } from "./tiktok-normalize";

/**
 * Social webhook events handed over by the edge Worker (/hooks/social/meta →
 * R2 social/pending/ → POST /internal/social-events). The Worker has already
 * checked the platform's signature; this checks it's the Worker asking
 * (INBOUND_SECRET), routes each entry to its team inbox and records it.
 *
 * Events are validated, routed through social_accounts (the only lookup
 * without a user), recorded in social_events_seen (a redelivery is skipped)
 * and filed into the team inbox (SocialService.ingestMeta) as the team.
 * A filing that fails forgets the delivery and fails the request, so the
 * Worker keeps the event in R2 and its cron hands it over again.
 */

export type { SocialPlatform };

/** Which social_accounts platforms a Meta webhook's `object` can be for. */
const META_OBJECTS: Record<string, SocialPlatform[]> = {
  page: ["facebook", "messenger"],
  instagram: ["instagram"],
};

export type MetaEntry = { id: string; time?: number; changes?: unknown[]; messaging?: unknown[] } & Record<string, unknown>;
export type MetaEvent = { object: string; entry: MetaEntry[] };

export class SocialEventError extends Error {}

/** A LinkedIn webhook body that can never be handled (the controller answers 400). */
export { LinkedInEventError };

/** A TikTok webhook body that can never be handled (the controller answers 400). */
export { TikTokEventError };

/** A Meta webhook body (Graph API "object" + "entry"), or throws SocialEventError. */
export function parseMetaEvent(body: unknown): MetaEvent {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new SocialEventError("Expected a JSON object");
  const { object, entry } = body as { object?: unknown; entry?: unknown };
  if (typeof object !== "string" || !META_OBJECTS[object]) throw new SocialEventError("Unsupported object");
  if (!Array.isArray(entry) || entry.length === 0 || entry.length > 1000) throw new SocialEventError("Expected entry[]");
  const entries = entry.map((e) => {
    if (!e || typeof e !== "object" || Array.isArray(e)) throw new SocialEventError("Bad entry");
    const id = (e as { id?: unknown }).id;
    if ((typeof id !== "string" && typeof id !== "number") || !/^\d{1,40}$/.test(String(id))) throw new SocialEventError("Bad entry id");
    return { ...(e as Record<string, unknown>), id: String(id) } as MetaEntry;
  });
  return { object, entry: entries };
}

/**
 * A stable key for one entry, for social_events_seen: Meta has no delivery
 * id, and redelivers the same entry byte for byte (after JSON parsing, the
 * same value), so a hash of the entry identifies a redelivery.
 */
export function entryKey(object: string, entry: MetaEntry): string {
  return createHash("sha256").update(`${object}\n${canonicalJson(entry)}`).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export type SocialEventsResult = { entries: number; routed: number; duplicates: number; unrouted: number };

/** How long handled deliveries are remembered; Meta retries for well under a day. */
const SEEN_TTL = "7 days";

@Injectable()
export class SocialEventsService {
  private readonly log = new Logger("SocialEvents");

  constructor(
    private readonly pg: PostgresService,
    private readonly store: SocialStore,
    @Inject(forwardRef(() => SocialService)) private readonly social: SocialService,
  ) {}

  async handleMeta(body: unknown, eventId: string): Promise<SocialEventsResult> {
    const event = parseMetaEvent(body);
    const platforms = META_OBJECTS[event.object]!;
    const ids = [...new Set(event.entry.map((e) => e.id))];
    // The only query without a user: which team inbox each account files into.
    const { rows } = await this.pg.systemQuery(
      `SELECT id, owner_id, platform, external_id FROM social_accounts
        WHERE external_id = ANY($1::text[]) AND platform = ANY($2::text[]) AND status <> 'disabled'`,
      [ids, platforms],
    );
    const byExternal = new Map<string, { id: string; owner_id: string; platform: string }>();
    // A Page connected for both comments and Messenger files into one team; either row routes it.
    for (const r of rows) if (!byExternal.has(r.external_id)) byExternal.set(r.external_id, r);

    const result: SocialEventsResult = { entries: event.entry.length, routed: 0, duplicates: 0, unrouted: 0 };
    for (const entry of event.entry) {
      const account = byExternal.get(entry.id);
      if (!account) {
        result.unrouted++;
        continue;
      }
      const key = entryKey(event.object, entry);
      const fresh = await runAsTeam(account.owner_id, null, async () => {
        const inserted = await this.pg.query(
          `INSERT INTO social_events_seen (platform, event_key) VALUES ($1, $2)
           ON CONFLICT DO NOTHING RETURNING 1`,
          [`meta:${event.object}`, key],
        );
        if (inserted.rowCount !== 1) return false;
        try {
          const row = await this.store.account(account.id);
          if (row) await this.social.ingestMeta(row, event.object, entry);
        } catch (e) {
          // Not handled after all: the Worker's retry must not look like a redelivery.
          await this.pg.query(`DELETE FROM social_events_seen WHERE platform = $1 AND event_key = $2`, [`meta:${event.object}`, key]);
          throw e;
        }
        return true;
      });
      if (!fresh) {
        result.duplicates++;
        continue;
      }
      result.routed++;
      // Shapes only: never content, ids of people, or tokens.
      this.log.log(
        `meta ${event.object} event ${eventId} for social account ${account.id} (${account.platform}): ` +
          `${entry.changes?.length ?? 0} change(s), ${entry.messaging?.length ?? 0} messaging item(s)`,
      );
    }
    if (result.unrouted) this.log.warn(`meta ${event.object} event ${eventId}: ${result.unrouted} entr(ies) for no connected account`);
    await this.prune(new Set(rows.map((r) => r.owner_id)));
    return result;
  }

  /**
   * A LinkedIn ORGANIZATION_SOCIAL_ACTION_NOTIFICATIONS batch (up to 10). Each
   * notification is routed by its organization, deduplicated on its
   * notificationId (every subscribed admin gets a copy with the same id, and
   * LinkedIn retries every 5 minutes for 8 hours), and filed as the team.
   */
  async handleLinkedIn(body: unknown, eventId: string): Promise<SocialEventsResult> {
    const event = parseLinkedInEvent(body);
    const orgs = [...new Set(event.notifications.map((n) => n.organizationalEntity!))];
    // The only query without a user: which team inbox each organization files into.
    const { rows } = orgs.length
      ? await this.pg.systemQuery(
          `SELECT id, owner_id, platform, external_id FROM social_accounts
            WHERE external_id = ANY($1::text[]) AND platform = 'linkedin' AND status <> 'disabled'`,
          [orgs],
        )
      : { rows: [] as any[] };
    const byOrg = new Map<string, { id: string; owner_id: string; platform: string }>(rows.map((r: any) => [r.external_id, r]));
    const result: SocialEventsResult = { entries: event.notifications.length, routed: 0, duplicates: 0, unrouted: 0 };
    const actions: Record<string, number> = {};
    for (const n of event.notifications) {
      const account = byOrg.get(n.organizationalEntity!);
      if (!account) {
        result.unrouted++;
        continue;
      }
      const key = `${n.organizationalEntity}:${n.notificationId}`;
      const fresh = await runAsTeam(account.owner_id, null, async () => {
        const inserted = await this.pg.query(`INSERT INTO social_events_seen (platform, event_key) VALUES ('linkedin', $1) ON CONFLICT DO NOTHING RETURNING 1`, [key]);
        if (inserted.rowCount !== 1) return false;
        try {
          const row = await this.store.account(account.id);
          if (row) await this.social.ingestLinkedIn(row, n);
        } catch (e) {
          // Not handled after all: the Worker's retry must not look like a redelivery.
          await this.pg.query(`DELETE FROM social_events_seen WHERE platform = 'linkedin' AND event_key = $1`, [key]);
          throw e;
        }
        return true;
      });
      if (!fresh) {
        result.duplicates++;
        continue;
      }
      result.routed++;
      const action = /^[A-Z_]{1,32}$/.test(n.action ?? "") ? n.action! : "other";
      actions[action] = (actions[action] ?? 0) + 1;
    }
    // Shapes only: never content, ids of people, or tokens.
    if (result.routed) this.log.log(`linkedin event ${eventId}: ${result.routed} notification(s) ${JSON.stringify(actions)}`);
    if (result.unrouted) this.log.warn(`linkedin event ${eventId}: ${result.unrouted} notification(s) for no connected organization`);
    await this.prune(new Set(rows.map((r: any) => r.owner_id as string)));
    return result;
  }

  /**
   * One TikTok webhook event. comment.update is routed by user_openid (the
   * business account), deduplicated on comment + action + time (TikTok
   * retries failed deliveries), and filed as the team. Other events (none
   * subscribed) are acknowledged and ignored.
   */
  async handleTikTok(body: unknown, eventId: string): Promise<SocialEventsResult> {
    const event = parseTikTokEvent(body);
    const result: SocialEventsResult = { entries: 1, routed: 0, duplicates: 0, unrouted: 0 };
    const key = tiktokEventKey(event);
    if (!event.content || !key) {
      this.log.log(`tiktok event ${eventId}: ignored ${/^[\w.]{1,64}$/.test(event.event) ? event.event : "other"}`);
      return { ...result, entries: 0 };
    }
    // The only query without a user: which team inbox the account files into.
    const { rows } = await this.pg.systemQuery(
      `SELECT id, owner_id, platform, external_id FROM social_accounts
        WHERE external_id = $1 AND platform = 'tiktok' AND status <> 'disabled'`,
      [event.userOpenId],
    );
    const account = rows[0] as { id: string; owner_id: string } | undefined;
    if (!account) {
      this.log.warn(`tiktok event ${eventId}: for no connected account`);
      return { ...result, unrouted: 1 };
    }
    const content = event.content;
    const fresh = await runAsTeam(account.owner_id, null, async () => {
      const inserted = await this.pg.query(`INSERT INTO social_events_seen (platform, event_key) VALUES ('tiktok', $1) ON CONFLICT DO NOTHING RETURNING 1`, [key]);
      if (inserted.rowCount !== 1) return false;
      try {
        const row = await this.store.account(account.id);
        if (row) await this.social.ingestTikTok(row, content);
      } catch (e) {
        // Not handled after all: the Worker's retry must not look like a redelivery.
        await this.pg.query(`DELETE FROM social_events_seen WHERE platform = 'tiktok' AND event_key = $1`, [key]);
        throw e;
      }
      return true;
    });
    if (fresh) result.routed = 1;
    else result.duplicates = 1;
    // Shapes only: never content, ids of people, or tokens.
    const action = /^[a-z_]{1,32}$/.test(content.comment_action) ? content.comment_action : "other";
    if (fresh) this.log.log(`tiktok event ${eventId}: comment ${action}`);
    await this.prune(new Set([account.owner_id]));
    return result;
  }

  /** Forgets old handled deliveries for the teams this event touched. */
  private async prune(teams: Set<string>) {
    for (const team of teams) {
      await runAsTeam(team, null, () =>
        this.pg.query(`DELETE FROM social_events_seen WHERE seen_at < NOW() - INTERVAL '${SEEN_TTL}'`),
      ).catch((e) => this.log.warn(`pruning social_events_seen failed: ${safeError(e)}`));
    }
  }
}
