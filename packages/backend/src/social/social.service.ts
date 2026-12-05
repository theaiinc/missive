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
import {
  exchangeMetaCode,
  FEED_WEBHOOK_FIELDS,
  INSTAGRAM_PAGE_FIELDS,
  instagramEnabled,
  MESSENGER_WEBHOOK_FIELDS,
  MetaApi,
  metaAppConfig,
  metaLoginScopes,
  metaLoginUrl,
  type ManagedPage,
} from "./meta-api";
import { InstagramAdapter, checkIgText } from "./instagram.adapter";
import { normalizeIgCommentChange, normalizeIgMessagingEvent } from "./instagram-normalize";
import { excerpt, normalizeFeedChange } from "./meta-normalize";
import { normalizeMessagingEvent, psidOf } from "./messenger-normalize";
import { checkDmWindow, checkPrivateReply } from "./messenger-window";
import { MessengerAdapter } from "./messenger.adapter";
import { outcomeOf, SocialRuleError, type AdapterContext, type Credentials, type PlatformAdapter } from "./platform";
import { SocialOutbox, idempotencyKey, type OutboxRow } from "./social-outbox";
import { SocialStore, socialMissiveId, socialThreadId, type SocialAccountRow, type SocialThreadRow } from "./social-store";
import { PLATFORM_NAMES, type OutboxPayload, type SocialActionKind, type SocialChange, type SocialItem, type SocialPlatform } from "./social-types";
import { canModerate, TeamsService, type GroupRole } from "./teams.service";
import type { MetaEntry } from "./social-events";
import { checkYtText, YouTubeAdapter, type YouTubeCredentials } from "./youtube.adapter";
import { exchangeGoogleCode, revokeGoogleToken, YOUTUBE_SCOPE, YouTubeApi, youtubeAuthUrl, youtubeOAuthConfig, type GoogleTokens } from "./youtube-api";
import { quotaToday, type QuotaState } from "./youtube-quota";
import { checkLiText, LinkedInAdapter, type LinkedInCredentials } from "./linkedin.adapter";
import { exchangeLinkedInCode, grantedScopes, LinkedInApi, linkedinAuthUrl, linkedinOAuthConfig, linkedinWebhookConfig, type LinkedInTokens } from "./linkedin-api";
import { normalizeLiComment, normalizeLiNotification, notificationComment, type LiNotification } from "./linkedin-normalize";
import { checkTtText, TikTokAdapter, type TikTokCredentials } from "./tiktok.adapter";
import { exchangeTikTokCode, revokeTikTokToken, TikTokApi, tiktokAuthUrl, tiktokGrantedScopes, tiktokOAuthConfig, type TikTokTokens } from "./tiktok-api";
import { normalizeTtComment, normalizeTtWebhook, videoUrl, type TtWebhookContent } from "./tiktok-normalize";

/** How far back a newly connected account is read. */
export const BACKFILL_DAYS = 14;
/** Media copied into Missive on ingest (platform media URLs expire). */
const MEDIA_MAX_BYTES = 10 * 1024 * 1024;
/** Images, video, Messenger voice notes and common documents; anything else stays a link. */
const MEDIA_TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "video/mp4": "mp4",
  "audio/mp4": "m4a",
  "audio/mpeg": "mp3",
  "audio/aac": "aac",
  "application/pdf": "pdf",
  "text/plain": "txt",
  "text/csv": "csv",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
};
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

/** What a pending Facebook Login or Google sign-in is waiting for (kept in memory for 15 minutes). */
type PendingConnect = {
  userId: string;
  teamId: string;
  until: number;
  platform: "meta" | "youtube" | "linkedin" | "tiktok";
  pages?: ManagedPage[];
  /** YouTube: the channels the Google account owns, and the tokens they'll share. */
  channels?: { id: string; name: string }[];
  google?: GoogleTokens;
  /** LinkedIn: the organizations the member administers (id = organization URN), the member, and the tokens they'll share. */
  orgs?: { id: string; name: string }[];
  personUrn?: string | null;
  linkedin?: LinkedInTokens;
  /** TikTok: the one business account the sign-in authorized (id = open_id), its handle, and its tokens. */
  tiktokAccounts?: { id: string; name: string }[];
  tiktokUsername?: string | null;
  tiktok?: TikTokTokens;
};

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
    this.register(new MessengerAdapter());
    this.register(new InstagramAdapter());
    this.register(new YouTubeAdapter());
    this.register(new LinkedInAdapter());
    this.register(new TikTokAdapter());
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
      updateState: (update) => this.store.updateState(account.id, update),
      setWebhookExpiry: (subscribedAt, expiresAt) => this.store.setWebhookExpiry(account.id, subscribedAt, expiresAt),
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
  async metaAuthorize(teamId: string, scopes: string[] = metaLoginScopes()): Promise<{ url: string }> {
    const config = metaAppConfig();
    if (!config) throw new BadRequestException("The Meta app isn't set up on this server (META_APP_ID, META_APP_SECRET)");
    return this.teams.asMember(
      teamId,
      async ({ user }) => {
        this.prunePending();
        const state = randomBytes(18).toString("base64url");
        this.pending.set(state, { userId: user.id, teamId, until: Date.now() + 15 * 60_000, platform: "meta" });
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
    if (!pending || pending.platform !== "meta" || pending.until < Date.now() || pending.userId !== requireUser().id) {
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
        for (const page of chosen) connected.push(...(await this.connectPage(page)));
        return connected;
      },
      { moderate: true },
    );
  }

  /**
   * Inside runAsTeam: one Page connected for its comments ("facebook") and,
   * when the person granted it, its Messenger DMs ("messenger"). The two
   * accounts share one connector (the Page token) and one webhook
   * subscription; the webhook router sends either kind of event to the team.
   * Returns the Page's accounts, the comments one first.
   */
  async connectFacebookPage(page: ManagedPage, fields: string[] = FEED_WEBHOOK_FIELDS): Promise<SocialAccountRow> {
    return (await this.connectPage(page, fields))[0]!;
  }

  private async connectPage(page: ManagedPage, feedFields: string[] = FEED_WEBHOOK_FIELDS): Promise<SocialAccountRow[]> {
    const credentials: FacebookCredentials = { pageId: page.id, pageAccessToken: page.accessToken };
    const connector = await this.connectors.save("facebook", { provider: "facebook", label: page.name, email: page.id, tokens: credentials, connectedAt: new Date().toISOString() });
    const api = new MetaApi(page.accessToken);
    // Messenger needs the MESSAGING task on the Page (an empty list: Meta didn't say, so try) and pages_messaging.
    let messenger = page.tasks.length === 0 || page.tasks.includes("MESSAGING");
    if (messenger) {
      try {
        await api.subscribeApp(page.id, [...feedFields, ...MESSENGER_WEBHOOK_FIELDS]);
      } catch (e) {
        // Declined pages_messaging (Facebook Login lets people untick it) or Messenger not added to the app:
        // the Page still joins for its comments.
        if (outcomeOf(e).kind !== "policy" && outcomeOf(e).kind !== "invalid") throw e;
        this.log.warn(`Page ${page.id}: Messenger webhooks refused (${outcomeOf(e).code}); connecting comments only`);
        messenger = false;
      }
    }
    if (!messenger) await api.subscribeApp(page.id, feedFields);
    const accounts = [await this.store.upsertAccount({ platform: "facebook", externalId: page.id, displayName: page.name, connectorId: connector.id, subscribedAt: new Date() })];
    if (messenger) accounts.push(await this.store.upsertAccount({ platform: "messenger", externalId: page.id, displayName: page.name, connectorId: connector.id, subscribedAt: new Date() }));
    const instagram = await this.connectLinkedInstagram(page, connector.id);
    if (instagram) accounts.push(instagram);
    const team = requireTeamId();
    for (const account of accounts) {
      await this.outbox.retryBlockedAuth(account.id);
      this.events.emit("social.account_connected", { teamId: team, platform: account.platform });
      void runAsTeam(team, null, () => this.reconcile(account, true)).catch((e) => this.log.warn(`Backfill for social account ${account.id} failed: ${safeError(e)}`));
    }
    this.wake(team);
    return accounts;
  }

  /**
   * Inside runAsTeam, while connecting a Page: its linked Instagram
   * professional account, if it has one and Instagram is on (META_INSTAGRAM),
   * joins the inbox too, for its comments and DMs ("instagram", external id =
   * IG user id). Created rather than offered: the person already picked the
   * Page and granted the Instagram permissions in the same Facebook Login, the
   * same way the Page's Messenger joins with it.
   *
   * It shares the Page's connector (the Page token is what the Instagram API
   * with Facebook Login uses) and the Page's webhook subscription (`feed`,
   * already subscribed above, installs the app on the Page; the `instagram`
   * object's fields are set in the App Dashboard). A Page with no linked IG
   * account, or a login that declined the Instagram permissions, just
   * connects without it.
   */
  private async connectLinkedInstagram(page: ManagedPage, connectorId: string): Promise<SocialAccountRow | null> {
    if (!instagramEnabled()) return null;
    let ig;
    try {
      ig = await new MetaApi(page.accessToken, "instagram").linkedInstagram(page.id);
    } catch (e) {
      if (outcomeOf(e).kind === "auth" || outcomeOf(e).kind === "transient" || outcomeOf(e).kind === "rate_limit") throw e;
      this.log.warn(`Page ${page.id}: couldn't read its Instagram account (${outcomeOf(e).code}); connecting without it`);
      return null;
    }
    if (!ig) return null;
    const account = await this.store.upsertAccount({
      platform: "instagram",
      externalId: ig.id,
      displayName: ig.username ? `@${ig.username}` : (ig.name ?? page.name),
      connectorId,
      subscribedAt: new Date(),
    });
    // The Page it's linked to, for Settings (shown under its Page) and for disconnecting.
    await this.store.mergeState(account.id, { pageId: page.id, username: ig.username ?? null });
    return { ...account, state: { ...account.state, pageId: page.id, username: ig.username ?? null } };
  }

  /** The Page webhook fields a set of connected platforms needs (one subscription per Page). */
  private pageFields(platforms: SocialPlatform[]): string[] {
    const fields = new Set<string>();
    for (const p of platforms) {
      if (p === "facebook") FEED_WEBHOOK_FIELDS.forEach((f) => fields.add(f));
      if (p === "messenger") MESSENGER_WEBHOOK_FIELDS.forEach((f) => fields.add(f));
      if (p === "instagram") INSTAGRAM_PAGE_FIELDS.forEach((f) => fields.add(f));
    }
    return [...fields];
  }

  // ── Connecting a YouTube channel (Google OAuth) ──

  /** Where to send a moderator so they can let Missive answer their channel's comments. */
  async youtubeAuthorize(teamId: string): Promise<{ url: string }> {
    const config = youtubeOAuthConfig();
    if (!config) throw new BadRequestException("YouTube isn't set up on this server (YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET)");
    return this.teams.asMember(
      teamId,
      async ({ user }) => {
        this.prunePending();
        const state = randomBytes(18).toString("base64url");
        this.pending.set(state, { userId: user.id, teamId, until: Date.now() + 15 * 60_000, platform: "youtube" });
        return { url: youtubeAuthUrl(config, state) };
      },
      { moderate: true },
    );
  }

  /** How the YouTube sign-in reaches Google (tests replace it). */
  fetchGoogle: typeof fetch = (input, init) => fetch(input, init);

  /** Google's redirect after the consent screen: trades the code, lists the channels to pick from. Returns where to go next. */
  async youtubeCallback(code: string | undefined, state: string | undefined, error?: string): Promise<string> {
    const back = (q: string) => `/settings?${q}#social-accounts`;
    const fail = (message: string) => {
      if (state) this.pending.delete(state);
      return back("social_error=" + encodeURIComponent(message));
    };
    const pending = state ? this.pending.get(state) : undefined;
    if (!pending || pending.platform !== "youtube" || pending.until < Date.now() || pending.userId !== requireUser().id) {
      return back("social_error=" + encodeURIComponent("That Google sign-in expired. Start it again from Settings."));
    }
    if (!code) return fail(error === "access_denied" ? "Google sign-in was cancelled." : "Google didn't send an authorization code.");
    try {
      const config = youtubeOAuthConfig();
      if (!config) return fail("YouTube isn't set up on this server.");
      const tokens = await exchangeGoogleCode(config, code, this.fetchGoogle);
      // Google lets people untick a scope on the consent screen: without force-ssl nothing works.
      if (tokens.scope && !tokens.scope.split(/\s+/).includes(YOUTUBE_SCOPE)) return fail("Missive needs permission to manage your YouTube comments. Connect again and leave that box ticked.");
      // access_type=offline with prompt=consent always sends one; without it the channel would drop within the hour.
      if (!tokens.refresh_token) return fail("Google didn't grant offline access. Remove Missive under myaccount.google.com/permissions, then connect again.");
      // Listing the channel costs a unit that no account's meter has yet (it doesn't exist): uncounted, like Google's own 1.
      const api = new YouTubeApi(async () => tokens.access_token, { charge: async () => undefined, exhausted: async () => undefined }, this.fetchGoogle);
      const channels = (await api.myChannels()).map((c) => ({ id: c.id, name: c.snippet?.title || c.snippet?.customUrl || c.id }));
      if (!channels.length) return fail("That Google account has no YouTube channel. Pick the channel's account (or brand account) when Google asks.");
      pending.channels = channels;
      pending.google = tokens;
      pending.until = Date.now() + 15 * 60_000;
      return back(`youtube_pick=${encodeURIComponent(state!)}`);
    } catch (e) {
      return fail(`YouTube didn't connect: ${safeError(e)}`);
    }
  }

  private youtubePending(state: string): PendingConnect & { channels: { id: string; name: string }[]; google: GoogleTokens } {
    const p = this.pending.get(state);
    if (!p || p.platform !== "youtube" || !p.channels || !p.google || p.until < Date.now() || p.userId !== requireUser().id) throw new NotFoundException("That Google sign-in expired");
    return p as PendingConnect & { channels: { id: string; name: string }[]; google: GoogleTokens };
  }

  /** The channels a finished Google sign-in can connect (names only; tokens never leave the server). */
  pendingChannels(state: string): { teamId: string; channels: { id: string; name: string }[] } {
    const p = this.youtubePending(state);
    return { teamId: p.teamId, channels: p.channels };
  }

  /** Connects the picked channels to the team inbox: stores their tokens, backfills 14 days. */
  async connectChannels(state: string, channelIds: string[]): Promise<SocialAccountRow[]> {
    const p = this.youtubePending(state);
    const chosen = p.channels.filter((c) => channelIds.includes(c.id));
    if (!chosen.length) throw new BadRequestException("Pick at least one channel");
    this.pending.delete(state);
    return this.teams.asMember(
      p.teamId,
      async () => {
        const team = requireTeamId();
        const connected: SocialAccountRow[] = [];
        for (const channel of chosen) {
          const credentials: YouTubeCredentials = {
            channelId: channel.id,
            accessToken: p.google.access_token,
            refreshToken: p.google.refresh_token!,
            expiresAt: Date.now() + (p.google.expires_in ?? 3600) * 1000,
            scope: p.google.scope,
          };
          const connector = await this.connectors.save("youtube", { provider: "youtube", label: channel.name, email: channel.id, tokens: credentials, connectedAt: new Date().toISOString() });
          // No webhook to subscribe: the poller is how comments come in.
          const account = await this.store.upsertAccount({ platform: "youtube", externalId: channel.id, displayName: channel.name, connectorId: connector.id, subscribedAt: new Date() });
          await this.outbox.retryBlockedAuth(account.id);
          this.events.emit("social.account_connected", { teamId: team, platform: "youtube" });
          void runAsTeam(team, null, () => this.reconcile(account, true)).catch((e) => this.log.warn(`Backfill for social account ${account.id} failed: ${safeError(e)}`));
          connected.push(account);
        }
        this.wake(team);
        return connected;
      },
      { moderate: true },
    );
  }

  // ── Connecting a LinkedIn company Page (LinkedIn OAuth, Community Management API) ──

  /** Where to send a moderator so they can let Missive answer their LinkedIn Page's comments. */
  async linkedinAuthorize(teamId: string): Promise<{ url: string }> {
    const config = linkedinOAuthConfig();
    if (!config) throw new BadRequestException("LinkedIn isn't set up on this server (LINKEDIN_CLIENT_ID, LINKEDIN_CLIENT_SECRET)");
    return this.teams.asMember(
      teamId,
      async ({ user }) => {
        this.prunePending();
        const state = randomBytes(18).toString("base64url");
        this.pending.set(state, { userId: user.id, teamId, until: Date.now() + 15 * 60_000, platform: "linkedin" });
        return { url: linkedinAuthUrl(config, state) };
      },
      { moderate: true },
    );
  }

  /** How the LinkedIn sign-in reaches LinkedIn (tests replace it). */
  fetchLinkedIn: typeof fetch = (input, init) => fetch(input, init);

  /** LinkedIn's redirect after the consent screen: trades the code, lists the organizations the member administers. */
  async linkedinCallback(code: string | undefined, state: string | undefined, error?: string): Promise<string> {
    const back = (q: string) => `/settings?${q}#social-accounts`;
    const fail = (message: string) => {
      if (state) this.pending.delete(state);
      return back("social_error=" + encodeURIComponent(message));
    };
    const pending = state ? this.pending.get(state) : undefined;
    if (!pending || pending.platform !== "linkedin" || pending.until < Date.now() || pending.userId !== requireUser().id) {
      return back("social_error=" + encodeURIComponent("That LinkedIn sign-in expired. Start it again from Settings."));
    }
    if (!code) return fail(error === "user_cancelled_authorize" || error === "user_cancelled_login" ? "LinkedIn sign-in was cancelled." : "LinkedIn didn't send an authorization code.");
    try {
      const config = linkedinOAuthConfig();
      if (!config) return fail("LinkedIn isn't set up on this server.");
      const tokens = await exchangeLinkedInCode(config, code, this.fetchLinkedIn);
      // Commenting as the organization needs w_organization_social (or its _feed twin).
      const scopes = grantedScopes(tokens.scope);
      if (scopes.length && !scopes.some((s) => s.startsWith("w_organization_social"))) return fail("Missive needs permission to comment as your LinkedIn Page. Connect again and allow it.");
      const api = new LinkedInApi(async () => tokens.access_token, this.fetchLinkedIn);
      const admin = await api.adminOrganizations();
      if (!admin.length) return fail("You aren't an administrator of a LinkedIn Page. Ask a Page admin to connect it.");
      const orgs: { id: string; name: string }[] = [];
      for (const { orgUrn } of admin.slice(0, 50)) orgs.push({ id: orgUrn, name: await api.organizationName(orgUrn) });
      pending.orgs = orgs;
      pending.personUrn = admin.find((a) => a.personUrn)?.personUrn ?? null;
      pending.linkedin = tokens;
      pending.until = Date.now() + 15 * 60_000;
      return back(`linkedin_pick=${encodeURIComponent(state!)}`);
    } catch (e) {
      return fail(`LinkedIn didn't connect: ${safeError(e)}`);
    }
  }

  private linkedinPending(state: string): PendingConnect & { orgs: { id: string; name: string }[]; linkedin: LinkedInTokens } {
    const p = this.pending.get(state);
    if (!p || p.platform !== "linkedin" || !p.orgs || !p.linkedin || p.until < Date.now() || p.userId !== requireUser().id) throw new NotFoundException("That LinkedIn sign-in expired");
    return p as PendingConnect & { orgs: { id: string; name: string }[]; linkedin: LinkedInTokens };
  }

  /** The organizations a finished LinkedIn sign-in can connect (names only; tokens never leave the server). */
  pendingOrganizations(state: string): { teamId: string; organizations: { id: string; name: string }[] } {
    const p = this.linkedinPending(state);
    return { teamId: p.teamId, organizations: p.orgs };
  }

  /** Connects the picked organizations: stores the member's tokens, then the backfill subscribes the webhook and reads 14 days. */
  async connectOrganizations(state: string, orgIds: string[]): Promise<SocialAccountRow[]> {
    const p = this.linkedinPending(state);
    const chosen = p.orgs.filter((o) => orgIds.includes(o.id));
    if (!chosen.length) throw new BadRequestException("Pick at least one Page");
    this.pending.delete(state);
    return this.teams.asMember(
      p.teamId,
      async () => {
        const team = requireTeamId();
        const now = Date.now();
        const connected: SocialAccountRow[] = [];
        for (const org of chosen) {
          const credentials: LinkedInCredentials = {
            orgUrn: org.id,
            personUrn: p.personUrn ?? null,
            accessToken: p.linkedin.access_token,
            expiresAt: now + (p.linkedin.expires_in ?? 60 * 86_400) * 1000,
            ...(p.linkedin.refresh_token ? { refreshToken: p.linkedin.refresh_token } : {}),
            ...(p.linkedin.refresh_token_expires_in ? { refreshTokenExpiresAt: now + p.linkedin.refresh_token_expires_in * 1000 } : {}),
            scope: p.linkedin.scope,
          };
          const connector = await this.connectors.save("linkedin", { provider: "linkedin", label: org.name, email: org.id, tokens: credentials, connectedAt: new Date().toISOString() });
          // The webhook subscription is made by maintain() on the backfill run (and kept up on every poll after).
          const account = await this.store.upsertAccount({ platform: "linkedin", externalId: org.id, displayName: org.name, connectorId: connector.id, subscribedAt: null, webhookExpiresAt: null });
          // A reconnect starts the subscription check over (the old one may belong to an admin who left).
          await this.store.mergeState(account.id, { subscriptionStatus: null, subscriptionCheckedAt: null, subscriptionError: null });
          const fresh = (await this.store.account(account.id)) ?? account;
          await this.outbox.retryBlockedAuth(account.id);
          this.events.emit("social.account_connected", { teamId: team, platform: "linkedin" });
          void runAsTeam(team, null, () => this.reconcile(fresh, true)).catch((e) => this.log.warn(`Backfill for social account ${account.id} failed: ${safeError(e)}`));
          connected.push(account);
        }
        this.wake(team);
        return connected;
      },
      { moderate: true },
    );
  }

  // ── Connecting a TikTok business account (TikTok API for Business, Accounts API) ──

  /**
   * Where to send a moderator so they can let Missive answer their TikTok
   * business account's comments (comments only: TikTok's DM API, Business
   * Messaging, is a gated beta and isn't built).
   */
  async tiktokAuthorize(teamId: string): Promise<{ url: string }> {
    const config = tiktokOAuthConfig();
    if (!config) throw new BadRequestException("TikTok isn't set up on this server (TIKTOK_APP_ID, TIKTOK_APP_SECRET)");
    return this.teams.asMember(
      teamId,
      async ({ user }) => {
        this.prunePending();
        const state = randomBytes(18).toString("base64url");
        this.pending.set(state, { userId: user.id, teamId, until: Date.now() + 15 * 60_000, platform: "tiktok" });
        return { url: tiktokAuthUrl(config, state) };
      },
      { moderate: true },
    );
  }

  /** How the TikTok sign-in reaches TikTok (tests replace it). */
  fetchTikTok: typeof fetch = (input, init) => fetch(input, init);

  /** TikTok's redirect after the consent page: trades the auth_code (10 minutes, single use) and names the account. */
  async tiktokCallback(code: string | undefined, state: string | undefined, error?: string): Promise<string> {
    const back = (q: string) => `/settings?${q}#social-accounts`;
    const fail = (message: string) => {
      if (state) this.pending.delete(state);
      return back("social_error=" + encodeURIComponent(message));
    };
    const pending = state ? this.pending.get(state) : undefined;
    if (!pending || pending.platform !== "tiktok" || pending.until < Date.now() || pending.userId !== requireUser().id) {
      return back("social_error=" + encodeURIComponent("That TikTok sign-in expired. Start it again from Settings."));
    }
    if (!code) return fail(error ? "TikTok sign-in was cancelled." : "TikTok didn't send an authorization code.");
    try {
      const config = tiktokOAuthConfig();
      if (!config) return fail("TikTok isn't set up on this server.");
      const tokens = await exchangeTikTokCode(config, code, this.fetchTikTok);
      // Replying needs comment.list.manage; reading (and the webhook) comment.list.
      const scopes = tiktokGrantedScopes(tokens.scope);
      if (scopes.length && !(scopes.includes("comment.list") && scopes.includes("comment.list.manage"))) {
        return fail("Missive needs permission to read and manage your TikTok comments. Connect again and allow it.");
      }
      const profile = await new TikTokApi(async () => tokens.access_token, tokens.open_id, this.fetchTikTok).profile();
      const name = profile.username ? `@${profile.username}` : (profile.displayName ?? "TikTok account");
      pending.tiktokAccounts = [{ id: tokens.open_id, name }];
      pending.tiktokUsername = profile.username ?? null;
      pending.tiktok = tokens;
      pending.until = Date.now() + 15 * 60_000;
      return back(`tiktok_pick=${encodeURIComponent(state!)}`);
    } catch (e) {
      return fail(`TikTok didn't connect: ${safeError(e)}`);
    }
  }

  private tiktokPending(state: string): PendingConnect & { tiktokAccounts: { id: string; name: string }[]; tiktok: TikTokTokens } {
    const p = this.pending.get(state);
    if (!p || p.platform !== "tiktok" || !p.tiktokAccounts || !p.tiktok || p.until < Date.now() || p.userId !== requireUser().id) throw new NotFoundException("That TikTok sign-in expired");
    return p as PendingConnect & { tiktokAccounts: { id: string; name: string }[]; tiktok: TikTokTokens };
  }

  /** The account a finished TikTok sign-in can connect (name only; tokens never leave the server). */
  pendingTikTokAccounts(state: string): { teamId: string; accounts: { id: string; name: string }[] } {
    const p = this.tiktokPending(state);
    return { teamId: p.teamId, accounts: p.tiktokAccounts };
  }

  /** Connects the TikTok account: stores its tokens, then the backfill subscribes the webhook and reads 14 days. */
  async connectTikTokAccounts(state: string, ids: string[]): Promise<SocialAccountRow[]> {
    const p = this.tiktokPending(state);
    const chosen = p.tiktokAccounts.filter((a) => ids.includes(a.id));
    if (!chosen.length) throw new BadRequestException("Pick the account");
    this.pending.delete(state);
    return this.teams.asMember(
      p.teamId,
      async () => {
        const team = requireTeamId();
        const now = Date.now();
        const connected: SocialAccountRow[] = [];
        for (const a of chosen) {
          const credentials: TikTokCredentials = {
            businessId: a.id,
            accessToken: p.tiktok.access_token,
            expiresAt: now + (p.tiktok.expires_in ?? 86_400) * 1000,
            ...(p.tiktok.refresh_token ? { refreshToken: p.tiktok.refresh_token } : {}),
            ...(p.tiktok.refresh_token_expires_in ? { refreshTokenExpiresAt: now + p.tiktok.refresh_token_expires_in * 1000 } : {}),
            scope: p.tiktok.scope,
          };
          const connector = await this.connectors.save("tiktok", { provider: "tiktok", label: a.name, email: a.id, tokens: credentials, connectedAt: new Date().toISOString() });
          const account = await this.store.upsertAccount({ platform: "tiktok", externalId: a.id, displayName: a.name, connectorId: connector.id, subscribedAt: null, webhookExpiresAt: null });
          // The handle builds video links; a reconnect re-checks the webhook subscription.
          await this.store.mergeState(account.id, { username: p.tiktokUsername ?? null, subscriptionStatus: null, subscriptionCheckedAt: null, subscriptionError: null });
          const fresh = (await this.store.account(account.id)) ?? account;
          await this.outbox.retryBlockedAuth(account.id);
          this.events.emit("social.account_connected", { teamId: team, platform: "tiktok" });
          void runAsTeam(team, null, () => this.reconcile(fresh, true)).catch((e) => this.log.warn(`Backfill for social account ${account.id} failed: ${safeError(e)}`));
          connected.push(account);
        }
        this.wake(team);
        return connected;
      },
      { moderate: true },
    );
  }

  async disconnect(teamId: string, accountId: string): Promise<void> {
    await this.teams.asMember(
      teamId,
      async () => {
        const account = await this.store.account(accountId);
        if (!account) throw new NotFoundException("No such account");
        if (account.platform === "facebook" || account.platform === "messenger" || account.platform === "instagram") {
          const ctx = await this.context(account).catch(() => null);
          const creds = ctx?.credentials as FacebookCredentials | undefined;
          const token = creds?.pageAccessToken;
          // The Page's comments, its Messenger and its linked Instagram share one Page subscription:
          // keep the fields the accounts that stay still need, and only unsubscribe when none is left.
          const pageId = account.platform === "instagram" ? creds?.pageId : account.externalId;
          if (token && pageId) {
            const staying = (await this.store.accounts()).filter(
              (a) => a.id !== account.id && a.connectorId === account.connectorId && (a.platform === "facebook" || a.platform === "messenger" || a.platform === "instagram"),
            );
            const fields = this.pageFields(staying.map((a) => a.platform));
            const api = new MetaApi(token);
            // UNVERIFIED: a POST to subscribed_apps is taken to replace the Page's field list (not add to it).
            const done = fields.length ? api.subscribeApp(pageId, fields) : api.unsubscribeApp(pageId);
            await done.catch((e) => this.log.warn(`Updating a Page's webhook subscription failed: ${safeError(e)}`));
          }
        }
        if (account.platform === "linkedin") {
          // Stop LinkedIn's notifications for it (best effort; it would lapse with the grant anyway).
          const cfg = linkedinWebhookConfig();
          const ctx = await this.context(account).catch(() => null);
          const creds = ctx?.credentials as Partial<LinkedInCredentials> | undefined;
          if (cfg && ctx && creds?.personUrn) {
            await (this.adapter("linkedin") as LinkedInAdapter)
              .api(ctx)
              .unsubscribe(cfg.appId, creds.personUrn, account.externalId)
              .catch((e) => this.log.warn(`Removing a LinkedIn webhook subscription failed: ${safeError(e)}`));
          }
        }
        if (account.platform === "tiktok") {
          // Revoke the grant (best effort). The app's comment webhook is app-wide and stays.
          const config = tiktokOAuthConfig();
          const token = ((await this.context(account).catch(() => null))?.credentials as Partial<TikTokCredentials> | undefined)?.accessToken;
          if (config && token) await revokeTikTokToken(config, token, this.fetchTikTok).catch((e) => this.log.warn(`Revoking a TikTok grant failed: ${safeError(e)}`));
        }
        await this.store.removeAccount(account.id);
        const others = (await this.store.accounts()).some((a) => a.connectorId === account.connectorId);
        if (account.platform === "youtube" && !others) {
          // Let go of the Google grant too (best effort; Settings can't reach it any more anyway).
          const creds = (await this.context(account).catch(() => null))?.credentials as Partial<YouTubeCredentials> | undefined;
          const token = creds?.refreshToken ?? creds?.accessToken;
          if (token) await revokeGoogleToken(token, this.fetchGoogle).catch((e) => this.log.warn(`Revoking a YouTube grant failed: ${safeError(e)}`));
        }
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
      // The router hands over whichever of the Page's accounts it found first: comments file into the
      // "facebook" one, Messenger into the "messenger" one (skipped if the Page isn't connected for it).
      const sibling = (platform: SocialPlatform) => (account.platform === platform ? Promise.resolve(account) : this.store.accountByExternal(platform, entry.id));
      if (entry.changes?.length) {
        const comments = await sibling("facebook");
        for (const change of entry.changes) {
          const c = comments && normalizeFeedChange(entry.id, change);
          if (c && (await this.apply(comments, c))) filed++;
        }
      }
      if (entry.messaging?.length) {
        const dms = await sibling("messenger");
        for (const event of entry.messaging) {
          const c = dms && dms.status !== "disabled" ? normalizeMessagingEvent(entry.id, event) : null;
          if (c && (await this.apply(dms!, c))) filed++;
        }
      }
    } else if (object === "instagram" && account.platform === "instagram") {
      // One account for the IG user's comments (changes[]) and DMs (messaging[]).
      for (const change of entry.changes ?? []) {
        const c = normalizeIgCommentChange(entry.id, change, entry.time);
        if (c && (await this.apply(account, c))) filed++;
      }
      for (const event of entry.messaging ?? []) {
        const c = normalizeIgMessagingEvent(entry.id, event);
        if (c && (await this.apply(account, c))) filed++;
      }
    }
    return filed;
  }

  /**
   * One routed LinkedIn notification (inside runAsTeam for the account's team).
   * A new or edited comment is read through the Comments API (the webhook's
   * copy doesn't say whether it's a reply, or under which post); a deleted one
   * is marked deleted. When the comment can't be read (gone, not allowed, the
   * sign-in lapsed) the webhook's own copy is filed instead. A LinkedIn outage
   * fails the hand-over, so the edge Worker keeps the event and retries it.
   */
  async ingestLinkedIn(account: SocialAccountRow, n: LiNotification): Promise<boolean> {
    const urn = notificationComment(n);
    if (!urn) return false;
    let change: SocialChange | null = null;
    if (n.action !== "COMMENT_DELETE" && account.status === "active") {
      try {
        const ctx = await this.context(account);
        const object = n.decoratedGeneratedActivity?.comment?.object;
        const c = await (this.adapter("linkedin") as LinkedInAdapter).api(ctx).comment(urn, object);
        const item = c && normalizeLiComment(account.externalId, { ...c, commentUrn: c.commentUrn ?? urn });
        if (item) change = { type: "upsert", item };
      } catch (e) {
        const outcome = outcomeOf(e);
        if (outcome.kind === "transient") throw e;
        if (outcome.kind === "auth") await this.needsReauth(account, outcome.message);
        this.log.warn(`Couldn't read a LinkedIn comment for social account ${account.id}: ${outcome.kind} ${outcome.code ?? ""}`);
      }
    }
    change ??= normalizeLiNotification(account.externalId, n);
    return change ? this.apply(account, change) : false;
  }

  /**
   * One routed TikTok comment.update (inside runAsTeam for the account's team).
   * A new comment is read through the API when it can be (its author's name,
   * and whether the account wrote it); otherwise the event's own copy is
   * filed, counted as ours when the outbox sent that comment id. A delete or
   * a visibility change is applied as is. A TikTok outage fails the
   * hand-over, so the edge Worker keeps the event and retries it.
   */
  async ingestTikTok(account: SocialAccountRow, c: TtWebhookContent): Promise<boolean> {
    let change = normalizeTtWebhook(account.externalId, c);
    if (!change) return false;
    if (change.type === "upsert") {
      if (account.status === "active") {
        try {
          const ctx = await this.context(account);
          const api = (this.adapter("tiktok") as TikTokAdapter).api(ctx);
          const parent = change.item.parentId;
          const page = parent ? await api.replies(c.video_id, parent) : await api.comments(c.video_id, { commentIds: [c.comment_id] });
          const found = page.comments.find((x) => x.comment_id === c.comment_id);
          const item = found && normalizeTtComment(account.externalId, { ...found, video_id: found.video_id ?? c.video_id, parent_comment_id: found.parent_comment_id ?? parent });
          if (item) change = { type: "upsert", item };
        } catch (e) {
          const outcome = outcomeOf(e);
          if (outcome.kind === "transient") throw e;
          if (outcome.kind === "auth") await this.needsReauth(account, outcome.message);
          this.log.warn(`Couldn't read a TikTok comment for social account ${account.id}: ${outcome.kind} ${outcome.code ?? ""}`);
        }
      }
      if (change.type === "upsert" && !change.item.fromAccount && (await this.outbox.byPlatformId(change.item.messageId))) change.item.fromAccount = true;
    }
    return this.apply(account, change);
  }

  /** Applies one change to the team inbox. Returns whether something was filed or updated. */
  async apply(account: SocialAccountRow, change: SocialChange, opts: { notify?: boolean } = {}): Promise<boolean> {
    if (change.type === "remove") return (await this.store.markRemoved(change.platform, change.messageId)) !== null;
    if (change.type === "hidden") {
      await this.store.markHidden(change.platform, change.messageId, change.hidden);
      return true;
    }
    if (change.type === "read") return this.store.markPeerRead(change.platform, change.threadKey, change.at);
    const item = change.item;
    if (item.kind === "comment" && item.postId && (!item.postUrl || !item.postExcerpt)) await this.fillPost(account, item);
    if ((item.platform === "messenger" || item.platform === "instagram") && item.kind === "dm" && !item.fromAccount && !item.authorName) await this.fillName(account, item);
    // Our own send coming back (a feed event by the Page, a Messenger echo): who in the team sent it.
    // An echo from Meta Business Suite or another tool matches nothing and is filed with no sender.
    const sentBy = item.fromAccount ? await this.senderOf(item) : null;
    const filed = await this.store.file(account, { ...item, text: item.text.slice(0, MAX_TEXT) }, sentBy);
    if (filed.isNew && item.attachments.length) await this.copyMedia(item, filed.missive.id);
    if (filed.isNew && !item.fromAccount && opts.notify !== false) {
      this.events.emit("social.received", { teamId: requireTeamId(), account: { id: account.id, platform: account.platform, name: account.displayName }, missive: filed.missive });
    }
    return true;
  }

  /** Who in the team sent an outbound item: the outbox row with its platform id, or (an echo that beat the send's answer) the one its metadata names. */
  private async senderOf(item: SocialItem): Promise<string | null> {
    const byId = await this.outbox.byPlatformId(item.messageId);
    if (byId) return byId.createdBy;
    if (!item.echoRef) return null;
    const row = await this.outbox.get(item.echoRef);
    return row && row.accountId && (row.kind === "dm" || row.kind === "private_reply") ? row.createdBy : null;
  }

  /** PSID → name, so a burst of messages from one person asks once. */
  private readonly names = new Map<string, string | null>();

  /** Webhook DMs carry no names: a new conversation looks the person up once (best effort). */
  private async fillName(account: SocialAccountRow, item: SocialItem) {
    const key = `${account.id}:${item.authorId}`;
    if (this.names.has(key)) {
      item.authorName = this.names.get(key) ?? undefined;
      return;
    }
    const known = await this.store.socialThread(socialThreadId(requireTeamId(), item.platform, item.threadKey));
    if (known?.authorName) {
      item.authorName = known.authorName;
      return;
    }
    let name: string | undefined;
    try {
      const ctx = await this.context(account);
      name =
        account.platform === "instagram"
          ? await (this.adapter("instagram") as InstagramAdapter).api(ctx).igProfileName(item.authorId)
          : await (this.adapter("messenger") as MessengerAdapter).api(ctx).profileName(item.authorId);
    } catch (e) {
      this.log.warn(`Couldn't read a ${PLATFORM_NAMES[account.platform]} profile for social account ${account.id}: ${safeError(e)}`);
    }
    if (this.names.size > 2000) this.names.clear();
    this.names.set(key, name ?? null);
    item.authorName = name;
  }

  private async fillPost(account: SocialAccountRow, item: SocialItem) {
    const key = `${account.id}:${item.postId}`;
    let post = this.posts.get(key);
    if (!post && (account.platform === "facebook" || account.platform === "instagram" || account.platform === "linkedin" || account.platform === "tiktok")) {
      try {
        const ctx = await this.context(account);
        if (account.platform === "tiktok") {
          // A webhook names the video only by id: the newest videos are read once (link and caption).
          const username = typeof account.state?.username === "string" ? account.state.username : null;
          const { videos } = await (this.adapter("tiktok") as TikTokAdapter).api(ctx).videos(20);
          for (const v of videos) this.posts.set(`${account.id}:${v.item_id}`, { url: videoUrl(v.item_id, v, username), excerpt: excerpt(v.caption ?? v.video_description) });
          post = this.posts.get(key) ?? { url: videoUrl(item.postId!, undefined, username) };
        } else if (account.platform === "linkedin") {
          // A webhook names the post only by URN: its text is read once (the link is built from the URN).
          const p = await (this.adapter("linkedin") as LinkedInAdapter).api(ctx).post(item.postId!);
          post = { url: item.postUrl, excerpt: excerpt(p?.commentary) };
        } else if (account.platform === "instagram") {
          // The comments webhook names only the media id: its link and caption are read once.
          const m = await (this.adapter("instagram") as InstagramAdapter).api(ctx).igMediaInfo(item.postId!);
          post = { url: m.permalink, excerpt: excerpt(m.caption) };
        } else {
          const p = await (this.adapter("facebook") as FacebookAdapter).api(ctx).post(item.postId!);
          post = { url: p.permalink_url, excerpt: excerpt(p.message) };
        }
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

  /** How media is downloaded (tests replace it). */
  fetchMedia: typeof fetch = (input, init) => fetch(input, init);

  /** Copies an item's media into Missive (encrypted attachments): platform media links expire. */
  private async copyMedia(item: SocialItem, missiveId: string) {
    const files = [];
    for (const [i, a] of item.attachments.slice(0, 4).entries()) {
      try {
        if (a.type === "link") continue;
        const res = await trackSocial(item.platform, () => this.fetchMedia(a.url, { signal: AbortSignal.timeout(20_000) }));
        const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
        const size = Number(res.headers.get("content-length") ?? 0);
        const ext = MEDIA_TYPES[type];
        if (!res.ok || !ext || size > MEDIA_MAX_BYTES) {
          await res.body?.cancel().catch(() => undefined);
          continue;
        }
        const content = Buffer.from(await res.arrayBuffer());
        if (content.length > MEDIA_MAX_BYTES) continue;
        files.push({ filename: `${a.type}-${i + 1}.${ext}`, mimeType: type, content });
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
      if (!(await this.actionsFor(account, thread.kind)).includes(req.kind)) throw new BadRequestException(`${PLATFORM_NAMES[account.platform]} can't do that`);
      this.checkRole(req.kind, role);
      const payload = await this.payloadFor(thread, account, req);
      // A private reply's key is the comment itself: one per comment, whoever sends it and however often.
      const key = req.kind === "private_reply" ? `${teamId}:private_reply:${payload.targetId}` : idempotencyKey(teamId, req.kind, payload, req.clientKey);
      const row = await this.outbox.enqueue({ accountId: account.id, threadId, kind: req.kind, payload, key, createdBy: user.id });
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
      if (account.platform === "linkedin") checkLiText(body);
      if (account.platform === "tiktok") checkTtText(body);
      const payload: OutboxPayload = { targetId: postId, text: body.slice(0, MAX_TEXT) };
      const row = await this.outbox.enqueue({ accountId, threadId: null, kind: "comment", payload, key: idempotencyKey(teamId, "comment", payload, clientKey), createdBy: user.id });
      return (await this.attempt(row.id)) ?? row;
    });
  }

  /**
   * What the team can do on this account's threads: the platform's actions,
   * less a Facebook private reply when the Page isn't connected for Messenger
   * (it is a Messenger message, and needs pages_messaging).
   */
  async actionsFor(account: SocialAccountRow, threadKind?: "comment" | "dm"): Promise<SocialActionKind[]> {
    let actions = [...(this.adapters.get(account.platform)?.actions ?? [])];
    // An account with both kinds of thread (Instagram): a DM thread only sends DMs; a comment thread does the rest.
    if (threadKind === "dm") actions = actions.filter((a) => a === "dm");
    else if (threadKind === "comment") actions = actions.filter((a) => a !== "dm");
    if (account.platform === "facebook" && actions.includes("private_reply")) {
      const messenger = await this.store.accountByExternal("messenger", account.externalId);
      if (!messenger || messenger.status === "disabled") return actions.filter((a) => a !== "private_reply");
    }
    return actions;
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
        if (account.platform === "instagram") {
          // Instagram comment replies are text only.
          if (!text) throw new BadRequestException("Instagram comment replies are text only");
          checkIgText("reply", text);
          return { targetId: threadKey, text };
        }
        if (account.platform === "youtube") {
          // So are YouTube's (10,000 characters; each costs 50 quota units).
          if (!text || imageUrl) throw new BadRequestException("YouTube replies are text only");
          checkYtText(text);
          return { targetId: threadKey, text };
        }
        if (account.platform === "linkedin") {
          // Text only at first (the plan); a nested comment as the organization.
          if (!text || imageUrl) throw new BadRequestException("LinkedIn replies are text only");
          checkLiText(text);
          return { targetId: threadKey, text };
        }
        if (account.platform === "tiktok") {
          // Text only (the reply endpoint also takes an uploaded image; not offered): under the top-level comment.
          if (!text || imageUrl) throw new BadRequestException("TikTok replies are text only");
          checkTtText(text);
          return { targetId: threadKey, text };
        }
        return { targetId: threadKey, text, imageUrl };
      case "dm": {
        if (thread.kind !== "dm") throw new BadRequestException("That isn't a conversation");
        if (!text && !imageUrl) throw new BadRequestException("Nothing to send");
        // The window, enforced here (not just in the composer): refused now rather than queued to bounce.
        const tag = checkDmWindow(thread.lastInboundAt, req.tag);
        if (account.platform === "instagram") checkIgText("dm", text);
        return { targetId: threadKey, recipientId: psidOf(threadKey) ?? thread.authorExternalId ?? undefined, text, imageUrl, tag };
      }
      case "private_reply": {
        if (thread.kind !== "comment") throw new BadRequestException("Private replies are for comments");
        // Text only: Meta's private reply takes one text message.
        if (!text) throw new BadRequestException("Nothing to send");
        if (account.platform === "instagram") checkIgText("private_reply", text);
        const target = req.messageId ?? threadKey;
        const comment = (await this.storage.getThreadMissives(thread.id)).find((m) => m.providerMessageId === target);
        if (!comment) throw new NotFoundException("No such comment in this thread");
        if (comment.direction !== "inbound") throw new SocialRuleError("Private replies go to someone else's comment, not the Page's own.");
        const alreadySent = !!(await this.outbox.byKey(`${requireTeamId()}:private_reply:${target}`)) || (target === threadKey && !!thread.privateReplyAt);
        const notAfter = checkPrivateReply(comment.receivedAt, alreadySent);
        return { targetId: target, recipientId: thread.authorExternalId ?? undefined, text, notAfter };
      }
      case "hide":
      case "delete":
      case "like": {
        const target = req.messageId ?? threadKey;
        // LinkedIn comment URNs carry parentheses and a comma: urn:li:comment:(urn:li:activity:1,2).
        if (!/^[\w.:(),-]{1,200}$/.test(target)) throw new BadRequestException("Bad message id");
        // The id must be one of this thread's messages (no acting on another team's objects).
        const messages = await this.storage.getThreadMissives(thread.id);
        const message = messages.find((m) => m.providerMessageId === target);
        if (!message) throw new NotFoundException("No such message in this thread");
        // YouTube deletes only the channel's own comments; anyone else's is rejected instead (see YouTubeAdapter).
        const own = account.platform === "youtube" && req.kind === "delete" ? message.direction === "outbound" : undefined;
        // LinkedIn deletes only the organization's own comments (the API deletes as the actor).
        if (account.platform === "linkedin" && req.kind === "delete" && message.direction !== "outbound") throw new SocialRuleError("LinkedIn only lets the Page delete its own comments.");
        // TikTok deletes only the account's own comments; anyone else's can be hidden.
        if (account.platform === "tiktok" && req.kind === "delete" && message.direction !== "outbound") throw new SocialRuleError("TikTok only lets the account delete its own comments. Hide this one instead.");
        return { targetId: target, hidden: req.kind === "hide" ? req.hidden !== false : undefined, ...(own !== undefined ? { own } : {}) };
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
      // A deadline set when it was queued (a private reply's 7 days): a late retry is blocked, not sent.
      if (row.payload.notAfter && Date.now() >= Date.parse(row.payload.notAfter)) throw new SocialRuleError("Too late: the platform's time limit for this passed before it could go.");
      const adapter = this.adapter(account.platform);
      const ctx = await this.context(account);
      const result = await adapter.perform(ctx, row, {
        threadKey,
        authorExternalId: thread?.authorExternalId ?? null,
        authorName: thread?.authorName ?? null,
        postId: thread?.postId ?? null,
        lastInboundAt: thread?.lastInboundAt ?? null,
        privateReplyAt: thread?.privateReplyAt ?? null,
      });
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
      // Its echo may have come in first (filed with no sender): then only record who sent it.
      const team = requireTeamId();
      const echoed = async (platform: SocialPlatform, id: string) => {
        if (!(await this.storage.getMissive(socialMissiveId(team, platform, id)))) return false;
        if (row.createdBy) await this.store.setSentBy(platform, id, row.createdBy);
        return true;
      };
      if (filed) {
        // A private reply files into the person's Messenger thread (the Page's "messenger" account).
        const into = filed.platform === account.platform ? account : await this.store.accountByExternal(filed.platform, filed.accountExternalId);
        if (into && !(await echoed(filed.platform, filed.messageId))) await this.store.file(into, filed, row.createdBy);
      } else if (row.kind === "dm" && !p.text) {
        // An image alone: its echo files it, with the image copied (an early filing here would skip the copy).
      } else if (platformId && (row.kind === "reply" || row.kind === "comment" || row.kind === "dm") && !(await echoed(account.platform, platformId))) {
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
            counterpartId: row.kind === "dm" ? (p.recipientId ?? undefined) : undefined,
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
        actions: account ? await this.actionsFor(account, thread.kind) : [],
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
        state: publicState(a),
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
function publicState(account: SocialAccountRow, now = Date.now()): Record<string, unknown> {
  const state = account.state;
  const out: Record<string, unknown> = {};
  // pageId/username: an Instagram account's linked Page (Settings shows it under that Page) and handle.
  for (const k of ["pageId", "username"]) if (k in state) out[k] = state[k];
  if (account.platform === "youtube") {
    // Today's spend (a new Pacific day reads 0 before the first call writes it).
    const q = quotaToday(state as QuotaState, now);
    Object.assign(out, { quotaDay: q.day, quotaUsed: q.used, quotaLimit: q.limit, quotaBlockedUntil: q.blockedUntil ? new Date(q.blockedUntil).toISOString() : null });
  }
  if (account.platform === "linkedin") {
    // The webhook subscription's health (its expiry is webhookExpiresAt) and when the yearly re-sign-in is due.
    for (const k of ["subscriptionStatus", "subscriptionCheckedAt", "subscriptionError", "grantExpiresAt"]) if (k in state) out[k] = state[k] ?? null;
  }
  if (account.platform === "tiktok") {
    // The app's comment webhook (set up or not, failing) and when TikTok's yearly re-sign-in is due.
    for (const k of ["subscriptionStatus", "subscriptionCheckedAt", "subscriptionError", "grantExpiresAt"]) if (k in state) out[k] = state[k] ?? null;
  }
  return out;
}

export { socialThreadId };
