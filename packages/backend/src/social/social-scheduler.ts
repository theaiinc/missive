import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { OnEvent } from "@nestjs/event-emitter";
import { PostgresService } from "../storage/postgres.service";
import { safeError } from "../log-safe";
import { SocialService } from "./social.service";

/**
 * Runs the social inbox's background work each minute: queued sends that
 * are due, reconciliation polls (Facebook every 15 minutes, catching missed
 * webhooks) and polling-only platforms (YouTube, TikTok).
 *
 * Neon suspends after 5 idle minutes, so this asks the database nothing
 * while no social account is connected (read once at startup, then hourly),
 * and a team only when something of its is due: SocialService keeps each
 * team's next retry and poll time in memory. Webhook ingest doesn't wait for this.
 */
@Injectable()
export class SocialScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger("SocialScheduler");
  private handle: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private hasAccounts: boolean | null = null;
  private checkedAt = 0;

  constructor(
    private readonly pg: PostgresService,
    private readonly social: SocialService,
  ) {}

  private get enabled() {
    return process.env.NODE_ENV !== "test" && process.env.MISSIVE_SOCIAL !== "off";
  }

  onModuleInit() {
    if (!this.enabled) return;
    this.handle = setInterval(() => void this.pass(), 60_000);
    setTimeout(() => void this.pass(), 45_000);
  }

  onModuleDestroy() {
    if (this.handle) clearInterval(this.handle);
  }

  /** A social account was connected: start running for it without waiting for the hourly check. */
  @OnEvent("social.account_connected")
  noteAccountConnected() {
    this.hasAccounts = true;
  }

  async pass(now = Date.now()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      if (this.hasAccounts === null || (!this.hasAccounts && now - this.checkedAt > 3_600_000)) {
        const { rows } = await this.pg.systemQuery(`SELECT EXISTS (SELECT 1 FROM social_accounts WHERE status <> 'disabled') AS any`);
        this.hasAccounts = !!rows[0]?.any;
        this.checkedAt = now;
      }
      if (!this.hasAccounts) return;
      const { sent, polled } = await this.social.runScheduled(now);
      if (sent || polled) this.log.log(`social: ${sent} send(s) attempted, ${polled} account(s) polled`);
    } catch (e) {
      this.log.warn(`Social pass failed: ${safeError(e)}`);
    } finally {
      this.running = false;
    }
  }
}
