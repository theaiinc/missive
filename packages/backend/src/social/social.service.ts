import { randomBytes } from "node:crypto";
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { EventEmitter2 } from "@nestjs/event-emitter";
import type { Missive } from "@theaiinc/missive-core";
import { ConnectorStore } from "../connector.store";
import { StorageService } from "../storage/storage.service";
import { requireTeamId, requireUser, runAsTeam } from "../request-context";
import { safeError } from "../log-safe";
import { trackSocial } from "./argus";
import { FacebookAdapter, type FacebookCredentials } from "./facebook.adapter";
import { exchangeMetaCode, MetaApi, metaAppConfig, metaLoginUrl, PAGE_COMMENT_SCOPES, type ManagedPage } from "./meta-api";
import { excerpt, normalizeFeedChange } from "./meta-normalize";
import { outcomeOf, SocialRuleError, type AdapterContext, type Credentials, type PlatformAdapter } from "./platform";
import { SocialOutbox, idempotencyKey, type OutboxRow } from "./social-outbox";
import { SocialStore, socialThreadId, type SocialAccountRow, type SocialThreadRow } from "./social-store";
import { PLATFORM_NAMES, type OutboxPayload, type SocialActionKind, type SocialChange, type SocialItem, type SocialPlatform } from "./social-types";
import { canModerate, TeamsService, type GroupRole } from "./teams.service";
import type { MetaEntry } from "./social-events";

/** How far back a newly connected account is read. */
export const BACKFILL_DAYS = 14;
/** Media copied into Missive on ingest (platform media URLs expire). */
const MEDIA_MAX_BYTES = 10 * 1024 * 1024;
const MEDIA_TYPES = /^(image\/(jpeg|png|gif|webp)|video\/mp4)$/;
const MAX_TEXT = 8000;

export type SocialThreadSummary = {
  id: string;
  accountId: string;
  platform: SocialPlatform;
  kind: "comment" | "dm";
  postId: string | null;
  postUrl: string | null;
  postExcerpt: string | null;
  author: string | null;
  status: "open" | "done";
  unread: number;
  lastInboundAt: string | null;
  lastMessage: { text: string; at: string; fromAccount: boolean; deleted: boolean } | null;
  assigneeId: string | null;
  updatedAt: string;
};

export type SocialInbox = {
  accounts: { id: string; platform: SocialPlatform; name: string; status: string; posts: { postId: string | null; postUrl: string | null; postExcerpt: string | null; threads: SocialThreadSummary[] }[] }[];
};

export type SocialMessage = Missive & { sentBy?: string | null; hidden?: boolean; liked?: boolean };

/** What a pending Facebook Login is waiting for (kept in memory for 15 minutes). */
type PendingConnect = { userId: string; teamId: string; until: number; pages?: ManagedPage[] };

/**
 * The social inbox: accounts connected to a team inbox, the events and polls
 * that fill it, and what the team sends from it.
 *
 * Webhook events arrive through SocialEventsService (routed to their team by
 * the one systemQuery there); everything here runs inside runAsTeam, either
 * as the team itself (ingest, scheduler) or as a member (the API).
 */
@Injectable()
export class SocialService {
  private readonly log = new Logger("Social");
  private readonly adapters = new Map<SocialPlatform, PlatformAdapter>();
  private readonly pending = new Map<string, PendingConnect>();
  /** Post id → its link and first line, so a burst of comments on one post fetches it once. */
  private readonly posts = new Map<string, { url?: string; excerpt?: string }>();

  constructor(
    private readonly store: SocialStore,
    private readonly outbox: SocialOutbox,
    private readonly connectors: ConnectorStore,
    private readonly storage: StorageService,
    private readonly teams: TeamsService,
    private readonly events: EventEmitter2,
  ) {
    this.register(new FacebookAdapter());
  }

  /** Adds (or, in tests, replaces) a platform. */
  register(adapter: PlatformAdapter): void {
    this.adapters.set(adapter.platform, adapter);
  }

  adapter(platform: SocialPlatform): PlatformAdapter {
    const a = this.adapters.get(platform);
    if (!a) throw new BadRequestException(`${PLATFORM_NAMES[platform] ?? platform} isn't supported yet`);
    return a;
  }

  // ── Credentials ──

  private async context(account: SocialAccountRow): Promise<AdapterContext> {
    const connector = account.connectorId ? await this.connectors.get(account.connectorId) : undefined;
    if (!connector) throw Object.assign(new Error("The account's credentials are gone; reconnect it"), { kind: "auth" });
    return {
      account,
      credentials: connector.tokens as Credentials,
      saveCredentials: async (next) => {
        await this.connectors.save(connector.provider, { ...connector, tokens: next });
      },
    };
  }

  /** The platform refused the account's sign-in: stop using it until someone reconnects, and tell the team. */
  async needsReauth(account: SocialAccountRow, reason: string): Promise<void> {
    if (account.status === "needs_reauth") return;
    await this.store.setAccountStatus(account.id, "needs_reauth", reason);
    if (account.connectorId) await this.connectors.markNeedsReauth(account.connectorId, reason).catch(() => undefined);
    this.events.emit("social.needs_reauth", { teamId: requireTeamId(), account: { id: account.id, platform: account.platform, name: account.displayName } });
  }

  // ── Connecting a Facebook Page (Facebook Login) ──

  /** Where to send a moderator so they can let Missive act for their Pages. */
  async metaAuthorize(teamId: string, scopes: string[] = PAGE_COMMENT_SCOPES): Promise<{ url: string }> {
    const config = metaAppConfig();
    if (!config) throw new BadRequestException("The Meta app isn't set up on this server (META_APP_ID, META_APP_SECRET)");
    return this.teams.asMember(
      teamId,
      async ({ user }) => {
        this.prunePending();
        const state = randomBytes(18).toString("base64url");
        this.pending.set(state, { userId: user.id, teamId, until: Date.now() + 15 * 60_000 });
        return { url: metaLoginUrl(config, state, scopes) };
      },
      { moderate: true },
    );
  }

  private prunePending() {
    const now = Date.now();
    for (const [k, v] of this.pending) if (v.until < now) this.pending.delete(k);
  }

  /** Facebook's redirect after Continue: trades the code, remembers the Pages to pick from. Returns where to go next. */
  async metaCallback(code: string | undefined, state: string | undefined, error?: string): Promise<string> {
    const back = (q: string) => `/settings?${q}#social-accounts`;
    const pending = state ? this.pending.get(state) : undefined;
    if (!pending || pending.until < Date.now() || pending.userId !== requireUser().id) {
      return back("social_error=" + encodeURIComponent("That Facebook sign-in expired. Start it again from Settings."));
    }
    if (!code) {
      this.pending.delete(state!);
      return back("social_error=" + encodeURIComponent(error ? "Facebook sign-in was cancelled." : "Facebook didn't send an authorization code."));
    }
    try {
      const userToken = await exchangeMetaCode(metaAppConfig()!, code);
      const pages = await new MetaApi(userToken).managedPages();
      // Replying and moderating as the Page needs the MODERATE task.
      pending.pages = pages.filter((p) => p.tasks.length === 0 || p.tasks.includes("MODERATE"));
      pending.until = Date.now() + 15 * 60_000;
      if (!pending.pages.length) {
        this.pending.delete(state!);
        return back("social_error=" + encodeURIComponent("No Facebook Page you can moderate was shared with Missive."));
      }
      return back(`social_pick=${encodeURIComponent(state!)}`);
    } catch (e) {
      this.pending.delete(state!);
      return back("social_error=" + encodeURIComponent(`Facebook didn't connect: ${safeError(e)}`));
    }
  }

  /** The Pages a finished sign-in can connect (names only; tokens never leave the server). */
  pendingPages(state: string): { teamId: string; pages: { id: string; name: string }[] } {
    const p = this.pending.get(state);
    if (!p?.pages || p.until < Date.now() || p.userId !== requireUser().id) throw new NotFoundException("That Facebook sign-in expired");
    return { teamId: p.teamId, pages: p.pages.map(({ id, name }) => ({ id, name })) };
  }

  /** Connects the picked Pages to the team inbox: stores their tokens, subscribes the feed webhook, backfills. */
  async connectPages(state: string, pageIds: string[]): Promise<SocialAccountRow[]> {
    const p = this.pending.get(state);
    if (!p?.pages || p.until < Date.now() || p.userId !== requireUser().id) throw new NotFoundException("That Facebook sign-in expired");
    const chosen = p.pages.filter((page) => pageIds.includes(page.id));
    if (!chosen.length) throw new BadRequestException("Pick at least one Page");
    this.pending.delete(state);
    return this.teams.asMember(
      p.teamId,
      async () => {
        const connected: SocialAccountRow[] = [];
        for (const page of chosen) connected.push(await this.connectFacebookPage(page));
        return connected;
      },
      { moderate: true },
    );
  }

  /** Inside runAsTeam: one Page connected for its comments. Exported for Messenger/Instagram to build on. */
  async connectFacebookPage(page: ManagedPage, fields: string[] = ["feed"]): Promise<SocialAccountRow> {
    const credentials: FacebookCredentials = { pageId: page.id, pageAccessToken: page.accessToken };
    const connector = await this.connectors.save("facebook", { provider: "facebook", label: page.name, email: page.id, tokens: credentials, connectedAt: new Date().toISOString() });
    await new MetaApi(page.accessToken).subscribeApp(page.id, fields);
    const account = await this.store.upsertAccount({ platform: "facebook", externalId: page.id, displayName: page.name, connectorId: connector.id, subscribedAt: new Date() });
    await this.outbox.retryBlockedAuth(account.id);
    const team = requireTeamId();
    this.wake(team);
    this.events.emit("social.account_connected", { teamId: team, platform: account.platform });
    void runAsTeam(team, null, () => this.reconcile(account, true)).catch((e) => this.log.warn(`Backfill for social account ${account.id} failed: ${safeError(e)}`));
    return account;
  }

  async disconnect(teamId: string, accountId: string): Promise<void> {
    await this.teams.asMember(
      teamId,
      async () => {
        const account = await this.store.account(accountId);
        if (!account) throw new NotFoundException("No such account");
        if (account.platform === "facebook" || account.platform === "messenger" || account.platform === "instagram") {
          const ctx = await this.context(account).catch(() => null);
          const token = (ctx?.credentials as FacebookCredentials | undefined)?.pageAccessToken;
          if (token) await new MetaApi(token).unsubscribeApp(account.externalId).catch((e) => this.log.warn(`Unsubscribing a Page failed: ${safeError(e)}`));
        }
        await this.store.removeAccount(account.id);
        const others = (await this.store.accounts()).some((a) => a.connectorId === account.connectorId);
        if (account.connectorId && !others) await this.connectors.remove(account.connectorId);
      },
      { moderate: true },
    );
  }

  // ── Incoming ──

  /** One routed Meta webhook entry (inside runAsTeam for the account's team). */
  async ingestMeta(account: SocialAccountRow, object: string, entry: MetaEntry): Promise<number> {
    let filed = 0;
    if (object === "page") {
      for (const change of entry.changes ?? []) {
        const c = normalizeFeedChange(entry.id, change);
        if (c && (await this.apply(account, c))) filed++;
      }
    }
    return filed;
  }

  /** Applies one change to the team inbox. Returns whether something was filed or updated. */
  async apply(account: SocialAccountRow, change: SocialChange, opts: { notify?: boolean } = {}): Promise<boolean> {
    if (change.type === "remove") return (await this.store.markRemoved(change.platform, change.messageId)) !== null;
    if (change.type === "hidden") {
      await this.store.markHidden(change.platform, change.messageId, change.hidden);
      return true;
    }
    const item = change.item;
    if (item.kind === "comment" && item.postId && (!item.postUrl || !item.postExcerpt)) await this.fillPost(account, item);
    // Our own send coming back (a feed event by the Page, a Messenger echo): who in the team sent it.
    const sentBy = item.fromAccount ? (await this.outbox.byPlatformId(item.messageId))?.createdBy ?? null : null;
    const filed = await this.store.file(account, { ...item, text: item.text.slice(0, MAX_TEXT) }, sentBy);
    if (filed.isNew && item.attachments.length) await this.copyMedia(item, filed.missive.id);
    if (filed.isNew && !item.fromAccount && opts.notify !== false) {
      this.events.emit("social.received", { teamId: requireTeamId(), account: { id: account.id, platform: account.platform, name: account.displayName }, missive: filed.missive });
    }
    return true;
  }

  private async fillPost(account: SocialAccountRow, item: SocialItem) {
    const key = `${account.id}:${item.postId}`;
    let post = this.posts.get(key);
    if (!post && account.platform === "facebook") {
      try {
        const ctx = await this.context(account);
        const p = await (this.adapter("facebook") as FacebookAdapter).api(ctx).post(item.postId!);
        post = { url: p.permalink_url, excerpt: excerpt(p.message) };
        if (this.posts.size > 2000) this.posts.clear();
        this.posts.set(key, post);
      } catch (e) {
        this.log.warn(`Couldn't read a post for social account ${account.id}: ${safeError(e)}`);
        return;
      }
    }
    item.postUrl ??= post?.url;
    item.postExcerpt ??= post?.excerpt;
  }

  /** Copies an item's media into Missive (encrypted attachments): platform media links expire. */
  private async copyMedia(item: SocialItem, missiveId: string) {
    const files = [];
    for (const [i, a] of item.attachments.slice(0, 4).entries()) {
      try {
        const target = item.platform === "messenger" ? "facebook" : item.platform;
        const res = await trackSocial(target, () => fetch(a.url, { signal: AbortSignal.timeout(20_000) }));
        const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim();
        const size = Number(res.headers.get("content-length") ?? 0);
        if (!res.ok || !MEDIA_TYPES.test(type) || size > MEDIA_MAX_BYTES) {
          await res.body?.cancel().catch(() => undefined);
          continue;
        }
        const content = Buffer.from(await res.arrayBuffer());
        if (content.length > MEDIA_MAX_BYTES) continue;
        files.push({ filename: `${a.type}-${i + 1}.${type.split("/")[1]}`, mimeType: type, content });
      } catch (e) {
        this.log.warn(`Couldn't copy ${item.platform} media: ${safeError(e)}`);
      }
    }
    if (files.length) await this.storage.saveAttachments(missiveId, files);
  }

  /**
   * Reads what the platform has since the account's cursor (14 days back on
   * the first run) and files anything missed. Inside runAsTeam for its team.
   */
  async reconcile(account: SocialAccountRow, backfill = false): Promise<number> {
    const adapter = this.adapters.get(account.platform);
    if (!adapter?.poll || account.status !== "active") return 0;
    const started = new Date();
    const since = account.cursorAt && !backfill ? new Date(Date.parse(account.cursorAt) - 5 * 60_000) : new Date(Date.now() - BACKFILL_DAYS * 86_400_000);
    let items: SocialItem[];
    try {
      const ctx = await this.context(account);
      await adapter.maintain?.(ctx);
      items = await adapter.poll(ctx, since);
    } catch (e) {
      const outcome = outcomeOf(e);
      if (outcome.kind === "auth") await this.needsReauth(account, outcome.message);
      else this.log.warn(`Polling social account ${account.id} (${account.platform}) failed: ${outcome.message}`);
      return 0;
    }
    let filed = 0;
    for (const item of items.sort((a, b) => a.at.localeCompare(b.at))) {
      try {
        // A backfilled item isn't news: filed without a notification.
        if (await this.apply(account, { type: "upsert", item }, { notify: !backfill })) filed++;
      } catch (e) {
        this.log.warn(`Filing a polled ${account.platform} item failed: ${safeError(e)}`);
      }
    }
    await this.store.setCursor(account.id, started, backfill);
    return filed;
  }

  // ── Outgoing ──

  /** Queues a reply (or another action) and tries it right away. */
  async act(
    teamId: string,
    threadId: string,
    req: { kind: SocialActionKind; text?: string; messageId?: string; hidden?: boolean; imageUrl?: string; tag?: "HUMAN_AGENT"; clientKey?: string },
  ): Promise<OutboxRow> {
    return this.teams.asMember(teamId, async ({ user, role }) => {
      const thread = await this.store.socialThread(threadId);
      if (!thread) throw new NotFoundException("No such thread");
      const account = await this.store.account(thread.accountId);
      if (!account) throw new NotFoundException("The thread's account isn't connected any more");
      const adapter = this.adapter(account.platform);
      if (!(adapter.actions as readonly string[]).includes(req.kind)) throw new BadRequestException(`${PLATFORM_NAMES[account.platform]} can't do that`);
      this.checkRole(req.kind, role);
      const payload = await this.payloadFor(thread, account, req);
      const row = await this.outbox.enqueue({ accountId: account.id, threadId, kind: req.kind, payload, key: idempotencyKey(teamId, req.kind, payload, req.clientKey), createdBy: user.id });
      return row.state === "pending" ? ((await this.attempt(row.id)) ?? row) : row;
    });
  }

  /** Comments as the account on one of its own posts (a new thread once it's filed). */
  async commentOnPost(teamId: string, accountId: string, postId: string, text: string, clientKey?: string): Promise<OutboxRow> {
    return this.teams.asMember(teamId, async ({ user }) => {
      const account = await this.store.account(accountId);
      if (!account) throw new NotFoundException("No such account");
      if (!(this.adapter(account.platform).actions as readonly string[]).includes("comment")) throw new BadRequestException(`${PLATFORM_NAMES[account.platform]} can't do that`);
      const body = text?.trim();
      if (!body) throw new BadRequestException("Nothing to send");
      if (!/^[\w.:-]{1,120}$/.test(postId ?? "")) throw new BadRequestException("Bad post id");
      const payload: OutboxPayload = { targetId: postId, text: body.slice(0, MAX_TEXT) };
      const row = await this.outbox.enqueue({ accountId, threadId: null, kind: "comment", payload, key: idempotencyKey(teamId, "comment", payload, clientKey), createdBy: user.id });
      return (await this.attempt(row.id)) ?? row;
    });
  }

  private checkRole(kind: SocialActionKind, role: GroupRole) {
    if ((kind === "hide" || kind === "delete") && !canModerate(role)) throw new ForbiddenException("Only the group's owners and moderators can hide or delete");
  }

  private async payloadFor(thread: SocialThreadRow, account: SocialAccountRow, req: { kind: SocialActionKind; text?: string; messageId?: string; hidden?: boolean; imageUrl?: string; tag?: "HUMAN_AGENT" }): Promise<OutboxPayload> {
    const t = await this.storage.getThread(thread.id);
    const threadKey = t?.providerThreadId ?? "";
    const text = req.text?.trim().slice(0, MAX_TEXT);
    const imageUrl = req.imageUrl && /^https:\/\/[^\s]{1,2000}$/.test(req.imageUrl) ? req.imageUrl : undefined;
    switch (req.kind) {
      case "reply":
        if (!text && !imageUrl) throw new BadRequestException("Nothing to send");
        return { targetId: threadKey, text, imageUrl };
      case "dm":
      case "private_reply":
        if (!text && !imageUrl) throw new BadRequestException("Nothing to send");
        return { targetId: req.kind === "private_reply" ? (req.messageId ?? threadKey) : threadKey, recipientId: thread.authorExternalId ?? undefined, text, imageUrl, tag: req.tag };
      case "hide":
      case "delete":
      case "like": {
        const target = req.messageId ?? threadKey;
        if (!/^[\w.:-]{1,200}$/.test(target)) throw new BadRequestException("Bad message id");
        // The id must be one of this thread's messages (no acting on another team's objects).
        const messages = await this.storage.getThreadMissives(thread.id);
        if (!messages.some((m) => m.providerMessageId === target)) throw new NotFoundException("No such message in this thread");
        return { targetId: target, hidden: req.kind === "hide" ? req.hidden !== false : undefined };
      }
      default:
        throw new BadRequestException("Unsupported action");
    }
  }

  /**
   * One attempt at a queued action (inside runAsTeam). Returns the row after
   * it, or null when it wasn't due or another attempt holds it.
   */
  async attempt(id: string): Promise<OutboxRow | null> {
    const row = await this.outbox.claim(id);
    if (!row) return null;
    const account = await this.store.account(row.accountId);
    if (!account) return this.outbox.finish(row, { ok: false, kind: "policy", code: "gone", message: "The account was disconnected" });
    if (account.status === "needs_reauth") return this.outbox.finish(row, { ok: false, kind: "auth", code: "auth", message: "Reconnect the account" });
    const thread = row.threadId ? await this.store.socialThread(row.threadId) : null;
    const threadKey = row.threadId ? ((await this.storage.getThread(row.threadId))?.providerThreadId ?? "") : row.payload.targetId;
    try {
      const adapter = this.adapter(account.platform);
      const ctx = await this.context(account);
      const result = await adapter.perform(ctx, row, { threadKey, authorExternalId: thread?.authorExternalId ?? null, postId: thread?.postId ?? null });
      const done = await this.outbox.finish(row, { ok: true, platformId: result.platformId });
      this.wake(requireTeamId(), Date.now() + 60_000);
      await this.afterSent(account, row, thread, threadKey, result.platformId, result.filed);
      return done;
    } catch (e) {
      if (e instanceof SocialRuleError) return this.outbox.finish(row, { ok: false, kind: "policy", code: "rule", message: e.message });
      const outcome = outcomeOf(e);
      if (outcome.kind === "auth") await this.needsReauth(account, outcome.message);
      this.log.warn(`Social ${row.kind} for account ${account.id} (${account.platform}) failed: ${outcome.kind} ${outcome.code ?? ""}`);
      const after = await this.outbox.finish(row, outcome);
      if (after.state === "pending") this.wake(requireTeamId(), Date.parse(after.nextAttemptAt));
      return after;
    }
  }

  /** Shows what was just sent in the thread, without waiting for its echo. */
  private async afterSent(account: SocialAccountRow, row: OutboxRow, thread: SocialThreadRow | null, threadKey: string, platformId: string | undefined, filed: SocialItem | undefined) {
    const p = row.payload;
    try {
      if (row.kind === "hide" && row.threadId) await this.store.markHidden(account.platform, p.targetId, p.hidden !== false);
      else if (row.kind === "delete") await this.store.markRemoved(account.platform, p.targetId);
      else if (row.kind === "like" && row.threadId) await this.store.markLiked(row.threadId, p.targetId);
      else if (row.kind === "private_reply" && row.threadId) await this.store.markPrivateReplied(row.threadId);
      if (filed) await this.store.file(account, filed, row.createdBy);
      else if (platformId && (row.kind === "reply" || row.kind === "comment" || row.kind === "dm")) {
        const now = new Date().toISOString();
        await this.store.file(
          account,
          {
            platform: account.platform,
            kind: row.kind === "dm" ? "dm" : "comment",
            accountExternalId: account.externalId,
            // A comment on a post starts its own thread.
            threadKey: row.kind === "comment" ? platformId : threadKey,
            messageId: platformId,
            parentId: row.kind === "reply" ? threadKey : undefined,
            postId: row.kind === "comment" ? p.targetId : (thread?.postId ?? undefined),
            postUrl: thread?.postUrl ?? undefined,
            postExcerpt: thread?.postExcerpt ?? undefined,
            authorId: account.externalId,
            authorName: account.displayName,
            fromAccount: true,
            text: p.text ?? "",
            at: now,
            attachments: [],
          },
          row.createdBy,
        );
      }
    } catch (e) {
      // It was sent; the echo or the next reconciliation files it.
      this.log.warn(`Filing a sent ${row.kind} failed: ${safeError(e)}`);
    }
  }

  /** Sends whatever is due for the current team (the scheduler calls this). */
  async deliverDue(): Promise<number> {
    let n = 0;
    for (const id of await this.outbox.due()) if (await this.attempt(id)) n++;
    return n;
  }

  // ── The inbox (as a member) ──

  async inbox(teamId: string, status: "open" | "done" | "all" = "open"): Promise<SocialInbox> {
    return this.teams.asMember(teamId, async () => {
      const accounts = await this.store.accounts();
      const threads = await this.store.socialThreads({ status });
      const latest = await this.store.latest(threads.map((t) => t.id));
      const assigned = await this.store.assignments(threads.map((t) => t.id));
      const byAccount = new Map(accounts.map((a) => [a.id, { id: a.id, platform: a.platform, name: a.displayName, status: a.status, posts: new Map<string, SocialInbox["accounts"][number]["posts"][number]>() }]));
      for (const t of threads) {
        const a = byAccount.get(t.accountId);
        if (!a) continue;
        const postKey = t.kind === "dm" ? "dm" : (t.postId ?? "");
        let post = a.posts.get(postKey);
        if (!post) a.posts.set(postKey, (post = { postId: t.kind === "dm" ? null : t.postId, postUrl: t.postUrl, postExcerpt: t.kind === "dm" ? "Direct messages" : t.postExcerpt, threads: [] }));
        const l = latest.get(t.id);
        post.threads.push({
          id: t.id,
          accountId: t.accountId,
          platform: t.platform,
          kind: t.kind,
          postId: t.postId,
          postUrl: t.postUrl,
          postExcerpt: t.postExcerpt,
          author: t.authorName,
          status: t.status,
          unread: l?.unread ?? 0,
          lastInboundAt: t.lastInboundAt,
          lastMessage: l ? { text: l.latest.body, at: l.latest.receivedAt, fromAccount: l.latest.direction === "outbound", deleted: l.latest.status === "deleted" } : null,
          assigneeId: assigned.get(t.id)?.assigneeId ?? null,
          updatedAt: t.updatedAt,
        });
      }
      return { accounts: [...byAccount.values()].map((a) => ({ ...a, posts: [...a.posts.values()] })) };
    });
  }

  async thread(teamId: string, threadId: string) {
    return this.teams.asMember(teamId, async ({ role }) => {
      const thread = await this.store.socialThread(threadId);
      if (!thread) throw new NotFoundException("No such thread");
      const account = await this.store.account(thread.accountId);
      const messages = (await this.storage.getThreadMissives(threadId)).reverse();
      const sentBy = await this.store.sentBy(messages.filter((m) => m.direction === "outbound").map((m) => m.id));
      const assignment = (await this.store.assignments([threadId])).get(threadId) ?? null;
      return {
        thread,
        account: account && { id: account.id, platform: account.platform, name: account.displayName, status: account.status, externalId: account.externalId },
        actions: account ? this.adapters.get(account.platform)?.actions ?? [] : [],
        role,
        messages: messages.map(
          (m): SocialMessage => ({ ...m, sentBy: sentBy.get(m.id) ?? null, hidden: thread.hiddenIds.includes(m.providerMessageId), liked: thread.likedIds.includes(m.providerMessageId) }),
        ),
        notes: await this.store.notes(threadId),
        assignment,
        outbox: await this.outbox.forThread(threadId),
      };
    });
  }

  async assign(teamId: string, threadId: string, assigneeId: string | null) {
    return this.teams.asMember(teamId, async ({ user }) => {
      if (assigneeId && !(await this.teams.members(teamId)).some((m) => m.id === assigneeId)) throw new BadRequestException("They aren't in this team");
      if (!(await this.store.socialThread(threadId))) throw new NotFoundException("No such thread");
      await this.store.assign(threadId, assigneeId, user.id);
    });
  }

  async addNote(teamId: string, threadId: string, text: string) {
    const body = text?.trim();
    if (!body) throw new BadRequestException("The note is empty");
    return this.teams.asMember(teamId, async ({ user }) => {
      if (!(await this.store.socialThread(threadId))) throw new NotFoundException("No such thread");
      await this.store.addNote(threadId, user.id, body.slice(0, 4000));
    });
  }

  async markRead(teamId: string, threadId: string, read: boolean) {
    return this.teams.asMember(teamId, async () => {
      if (!(await this.store.socialThread(threadId))) throw new NotFoundException("No such thread");
      await this.storage.setThreadRead(threadId, read);
    });
  }

  async setStatus(teamId: string, threadId: string, status: "open" | "done") {
    if (status !== "open" && status !== "done") throw new BadRequestException("Bad status");
    return this.teams.asMember(teamId, async () => {
      if (!(await this.store.socialThread(threadId))) throw new NotFoundException("No such thread");
      await this.store.setThreadStatus(threadId, status);
    });
  }

  async accounts(teamId: string) {
    return this.teams.asMember(teamId, async () =>
      (await this.store.accounts()).map((a) => ({
        id: a.id,
        platform: a.platform,
        name: a.displayName,
        externalId: a.externalId,
        status: a.status,
        lastError: a.lastError,
        subscribedAt: a.subscribedAt,
        webhookExpiresAt: a.webhookExpiresAt,
        backfilledAt: a.backfilledAt,
        cursorAt: a.cursorAt,
        state: publicState(a.state),
      })),
    );
  }

  /** The team inboxes (re-read hourly, so the scheduler doesn't wake the database every minute). */
  private teamIds: { ids: string[]; at: number } | null = null;
  /** When each team next has something due (a retry, a poll); 0 = look now. Kept in memory. */
  private readonly nextRun = new Map<string, number>();

  /** Something for `teamId` is due at `at` (a retry was scheduled, an account connected). */
  wake(teamId: string, at = 0): void {
    this.nextRun.set(teamId, Math.min(this.nextRun.get(teamId) ?? Number.POSITIVE_INFINITY, at));
    if (this.teamIds && !this.teamIds.ids.includes(teamId)) this.teamIds.ids.push(teamId);
  }

  /** The scheduler: for each team with something due, sends what's queued and polls accounts that are due. */
  async runScheduled(now = Date.now()): Promise<{ sent: number; polled: number }> {
    let sent = 0;
    let polled = 0;
    if (!this.teamIds || now - this.teamIds.at > 3_600_000) this.teamIds = { ids: await this.teams.allTeamIds(), at: now };
    for (const teamId of this.teamIds.ids) {
      if ((this.nextRun.get(teamId) ?? 0) > now) continue;
      await runAsTeam(teamId, null, async () => {
        const accounts = await this.store.accounts();
        let next = now + 3_600_000;
        if (accounts.length) {
          sent += await this.deliverDue().catch((e) => (this.log.warn(`Social outbox for a team failed: ${safeError(e)}`), 0));
          for (const account of accounts) {
            const every = this.adapters.get(account.platform)?.pollEveryMs;
            if (!every || account.status !== "active") continue;
            const dueAt = account.cursorAt ? Date.parse(account.cursorAt) + every : 0;
            if (dueAt > now) {
              next = Math.min(next, dueAt);
              continue;
            }
            polled++;
            await this.reconcile(account, !account.backfilledAt).catch((e) => this.log.warn(`Polling a social account failed: ${safeError(e)}`));
            next = Math.min(next, now + every);
          }
          const retry = await this.outbox.nextRetryAt();
          if (retry) next = Math.min(next, retry);
        }
        this.nextRun.set(teamId, next);
      });
    }
    return { sent, polled };
  }
}

/** Account state the web app may see (quota counters, not subscription secrets). */
function publicState(state: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of ["quotaDay", "quotaUsed", "quotaLimit"]) if (k in state) out[k] = state[k];
  return out;
}

export { socialThreadId };
