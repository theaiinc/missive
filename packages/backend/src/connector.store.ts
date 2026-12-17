import { openForOwner, sealForCurrentUser } from "./data-cipher";
import { addressIndex } from "./identity-crypto";
import { Injectable, Optional } from "@nestjs/common";
import { EventEmitter2 } from "@nestjs/event-emitter";
import { google, type Auth } from "googleapis";
import { PostgresService } from "./storage/postgres.service";
import { mainSite } from "./auth/sites";

export interface StoredConnector {
  id: string;
  provider: string;
  label: string;
  email: string;
  tokens: Record<string, any>;
  connectedAt: string;
  lastSyncAt?: string | null;
  /** 'active', or 'needs_reauth' once the provider has refused the stored refresh token. */
  status?: string;
  lastError?: string | null;
  /** When mail synced before attachments were kept got its files (SyncService.backfillAttachments). */
  attachmentsBackfilledAt?: string | null;
}

/** The provider refused the stored refresh token; the person has to reconnect the account. */
export class ReauthRequiredError extends Error {
  constructor(readonly connectorId: string, message = "Reconnect this account — the provider no longer accepts the saved sign-in") {
    super(message);
    this.name = "ReauthRequiredError";
  }
}

/** A token-endpoint refusal that no retry will fix: invalid_grant, or HTTP 400/401. */
export function isRefreshRejected(err: unknown): boolean {
  const e = err as { status?: unknown; code?: unknown; message?: unknown; response?: { status?: unknown } } | null;
  const status = Number(e?.status ?? e?.response?.status ?? e?.code);
  return status === 400 || status === 401 || /invalid_grant/i.test(String(e?.message ?? ""));
}

/**
 * The web app's OAuth landing page (pages/OAuthCallback) at the address the
 * person is using (see auth/sites.ts), so connecting an account from
 * mail.bugmole.com returns there, where their session is. Each address must
 * be an allowed redirect in the Google / Microsoft app.
 */
const oauthRedirect = (appUrl: string, override: string | undefined) => override || `${appUrl}/oauth`;
const gmailRedirect = (appUrl: string) => oauthRedirect(appUrl, process.env.GMAIL_REDIRECT_URI);
const outlookRedirect = (appUrl: string) => oauthRedirect(appUrl, process.env.OUTLOOK_REDIRECT_URI);
const gcalRedirect = (appUrl: string) => oauthRedirect(appUrl, process.env.GCAL_REDIRECT_URI);

/**
 * Google Calendar is its own connection with its own OAuth app (GCAL_CLIENT_ID):
 * read-only calendar access is a "sensitive" scope that can pass Google's
 * standard review, while Gmail's scopes are "restricted" and keep the Gmail
 * app in testing. Keeping them apart lets anyone connect a calendar.
 */
export const GCAL_SCOPES = [
  "openid",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/calendar.readonly",
];
/** Asked for only when someone chooses to change Google events from Missive. */
export const GCAL_EDIT_SCOPE = "https://www.googleapis.com/auth/calendar.events";

@Injectable()
export class ConnectorStore {
  constructor(private readonly pg: PostgresService, @Optional() private readonly events?: EventEmitter2) {}

  /**
   * Refreshes in flight, per connector. A refresh token can be single-use
   * (Microsoft rotates it), so two overlapping refreshes would make the second
   * reuse a token the first already spent. Callers share one result instead.
   */
  private readonly refreshing = new Map<string, Promise<string>>();

  /**
   * Access tokens refreshed with a refresh token the provider didn't change
   * (Google never rotates it), by connector id. They're only an hour's
   * shortcut, so they live in memory: saving each one woke the database up
   * every hour for every account. After a restart the account just refreshes once.
   */
  private readonly accessTokens = new Map<string, { access_token: string; expiry_date: number }>();

  /** A remembered access token still good for a minute, if any. */
  private rememberedToken(connectorId: string): string | null {
    const t = this.accessTokens.get(connectorId);
    return t && t.expiry_date > Date.now() + 60000 ? t.access_token : null;
  }

  /**
   * When each account was last checked with the provider, by connector id.
   * Checking every minute and finding nothing new used to write last_sync_at
   * each time, which kept the database awake around the clock. Now it's kept
   * here, shown in place of the stored time, and written at most every
   * LAST_SYNC_PERSIST_MS (so a restart doesn't lose it for long).
   */
  private readonly checkedAt = new Map<string, { at: string; persistedAt: number }>();

  private withCheckedAt(connector: StoredConnector): StoredConnector {
    const checked = this.checkedAt.get(connector.id)?.at;
    if (checked && (!connector.lastSyncAt || Date.parse(checked) > Date.parse(connector.lastSyncAt))) {
      return { ...connector, lastSyncAt: checked };
    }
    return connector;
  }

  private dedupeRefresh(connectorId: string, run: () => Promise<string>): Promise<string> {
    const running = this.refreshing.get(connectorId);
    if (running) return running;
    const next = run().finally(() => this.refreshing.delete(connectorId));
    this.refreshing.set(connectorId, next);
    return next;
  }

  /**
   * Stops syncing this connector until the person reconnects it (save() clears the flag).
   * The first time, it tells them (connector.needs_reauth: a push notification), so a
   * dropped account doesn't just go quiet; the app also shows a banner (ConnectionAlert).
   */
  async markNeedsReauth(id: string, reason: string): Promise<void> {
    const { rows } = await this.pg.query(
      "UPDATE connectors SET status = 'needs_reauth', last_error = $2, updated_at = NOW() WHERE id = $1 AND status <> 'needs_reauth' RETURNING id",
      [id, reason.slice(0, 300)]
    );
    if (!rows.length) return;
    const connector = await this.get(id).catch(() => null);
    this.events?.emit("connector.needs_reauth", { provider: connector?.provider ?? id.split(":")[0], email: connector?.email ?? "" });
  }

  /** Runs a token refresh; a refusal from the token endpoint flags the connector instead of being retried. */
  private async refreshOrFlag<T>(connectorId: string, refresh: () => Promise<T>): Promise<T> {
    try {
      return await refresh();
    } catch (err) {
      if (!isRefreshRejected(err)) throw err;
      const error = new ReauthRequiredError(connectorId);
      await this.markNeedsReauth(connectorId, error.message);
      throw error;
    }
  }

  // ── Gmail OAuth ──

  /** appUrl only matters for the sign-in and code exchange; refreshing doesn't use a redirect. */
  createOAuth2Client(appUrl = mainSite().appUrl): Auth.OAuth2Client {
    return new google.auth.OAuth2(
      process.env.GMAIL_CLIENT_ID,
      process.env.GMAIL_CLIENT_SECRET,
      gmailRedirect(appUrl)
    );
  }

  getGmailAuthUrl(appUrl: string): string {
    const oauth2 = this.createOAuth2Client(appUrl);
    return oauth2.generateAuthUrl({
      access_type: "offline",
      prompt: "consent",
      state: "gmail",
      // As few as the features need (Google's verification checks): modify
      // reads mail and sets the UNREAD label, which readonly can't; send replies.
      scope: [
        "https://www.googleapis.com/auth/gmail.send",
        "https://www.googleapis.com/auth/gmail.modify",
        "https://www.googleapis.com/auth/userinfo.email",
      ],
    });
  }

  getOAuthClientForConnector(connector: StoredConnector): Auth.OAuth2Client {
    const oauth2 = this.createOAuth2Client();
    oauth2.setCredentials(connector.tokens);
    return oauth2;
  }

  // ── Google Calendar OAuth (its own app; see GCAL_SCOPES) ──

  createCalendarOAuthClient(appUrl = mainSite().appUrl): Auth.OAuth2Client {
    return new google.auth.OAuth2(process.env.GCAL_CLIENT_ID, process.env.GCAL_CLIENT_SECRET, gcalRedirect(appUrl));
  }

  getGcalAuthUrl(appUrl: string, opts: { edit?: boolean; email?: string } = {}): string {
    return this.createCalendarOAuthClient(appUrl).generateAuthUrl({
      access_type: "offline",
      prompt: "consent",
      state: "gcal",
      scope: opts.edit ? [...GCAL_SCOPES, GCAL_EDIT_SCOPE] : GCAL_SCOPES,
      ...(opts.email ? { login_hint: opts.email } : {}),
    });
  }

  /** A valid Google Calendar access token, refreshed (and saved) when it has expired. */
  async getValidGcalToken(connectorId: string): Promise<string> {
    const connector = await this.get(connectorId);
    if (!connector || connector.provider !== "gcal") throw new Error(`Invalid or missing Google Calendar connector: ${connectorId}`);
    const tokens = connector.tokens;
    if (tokens.access_token && Number(tokens.expiry_date ?? 0) > Date.now() + 60000) return tokens.access_token;
    const remembered = this.rememberedToken(connectorId);
    if (remembered) return remembered;
    if (!tokens.refresh_token) throw new Error("No refresh token available — reconnect Google Calendar");
    const oauth2 = this.createCalendarOAuthClient();
    oauth2.setCredentials({ refresh_token: tokens.refresh_token });
    const { credentials } = await oauth2.refreshAccessToken();
    const fresh = {
      access_token: credentials.access_token!,
      refresh_token: credentials.refresh_token ?? tokens.refresh_token,
      expiry_date: credentials.expiry_date ?? undefined,
    };
    if (this.remember(connectorId, fresh, tokens.refresh_token)) return fresh.access_token;
    await this.save("gcal", { provider: "gcal", label: connector.label, email: connector.email, tokens: fresh, connectedAt: connector.connectedAt });
    return fresh.access_token;
  }

  /**
   * Get a valid Gmail access token, refreshing if expired.
   * Updates stored tokens when refreshed.
   */
  async getValidGmailToken(connectorId: string): Promise<string> {
    return this.dedupeRefresh(connectorId, async () => {
      const connector = await this.get(connectorId);
      if (!connector || connector.provider !== "gmail") {
        throw new Error(`Invalid or missing Gmail connector: ${connectorId}`);
      }
      if (connector.status === "needs_reauth") throw new ReauthRequiredError(connectorId);

      const tokens = connector.tokens;
      const expiry = tokens.expiry_date ? Number(tokens.expiry_date) : 0;

      // If still valid, return current access token
      if (tokens.access_token && expiry > Date.now() + 60000) {
        return tokens.access_token;
      }
      const remembered = this.rememberedToken(connectorId);
      if (remembered) return remembered;

      // Need to refresh
      if (!tokens.refresh_token) {
        await this.markNeedsReauth(connectorId, "No refresh token saved");
        throw new ReauthRequiredError(connectorId);
      }

      const oauth2 = this.createOAuth2Client();
      oauth2.setCredentials({ refresh_token: tokens.refresh_token });
      const { credentials } = await this.refreshOrFlag(connectorId, () => oauth2.refreshAccessToken());

      // Save updated tokens
      const freshTokens = {
        access_token: credentials.access_token!,
        refresh_token: credentials.refresh_token ?? tokens.refresh_token,
        expiry_date: credentials.expiry_date ?? undefined,
      };
      if (this.remember(connectorId, freshTokens, tokens.refresh_token)) return freshTokens.access_token;
      await this.save("gmail", {
        provider: "gmail",
        label: connector.label,
        email: connector.email,
        tokens: freshTokens,
        connectedAt: connector.connectedAt,
      });

      return freshTokens.access_token;
    });
  }

  /**
   * Keeps a refreshed access token in memory instead of saving it, when the
   * refresh token is the one already stored. False when it must be saved.
   */
  private remember(
    connectorId: string,
    fresh: { access_token: string; refresh_token?: string; expiry_date?: number },
    storedRefreshToken: string,
  ): boolean {
    if (!fresh.expiry_date || fresh.refresh_token !== storedRefreshToken) return false;
    this.accessTokens.set(connectorId, { access_token: fresh.access_token, expiry_date: fresh.expiry_date });
    return true;
  }

  // ── Outlook / Microsoft OAuth ──

  private get outlookTenant(): string {
    // The Worker passes "" when OUTLOOK_TENANT isn't set, which made the URL "//oauth2/…".
    return process.env.OUTLOOK_TENANT || "common";
  }

  getOutlookAuthUrl(appUrl: string): string {
    const clientId = process.env.OUTLOOK_CLIENT_ID;
    const redirectUri = outlookRedirect(appUrl);
    const scope =
      "openid profile email User.Read Mail.Read Mail.ReadBasic Mail.Send offline_access IMAP.AccessAsUser.All Calendars.Read";
    return (
      `https://login.microsoftonline.com/${this.outlookTenant}/oauth2/v2.0/authorize?` +
      new URLSearchParams({
        client_id: clientId ?? "",
        response_type: "code",
        redirect_uri: redirectUri,
        scope,
        state: "outlook",
      }).toString()
    );
  }

  async exchangeOutlookCode(
    code: string,
    appUrl: string
  ): Promise<{
    tokens: { access_token: string; refresh_token?: string; expiry_date?: number };
    email: string;
  }> {
    const redirectUri = outlookRedirect(appUrl);
    const res = await fetch(
      `https://login.microsoftonline.com/${this.outlookTenant}/oauth2/v2.0/token`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: process.env.OUTLOOK_CLIENT_ID ?? "",
          client_secret: process.env.OUTLOOK_CLIENT_SECRET ?? "",
          code,
          redirect_uri: redirectUri,
          grant_type: "authorization_code",
        }).toString(),
      }
    );
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Outlook token exchange failed: ${res.status} ${text}`);
    }
    const data = await res.json() as Record<string, any>;

    // Get user email from /me
    const meRes = await fetch("https://graph.microsoft.com/v1.0/me", {
      headers: { Authorization: `Bearer ${data.access_token}` },
    });
    const me = await meRes.json() as Record<string, any>;

    return {
      tokens: {
        access_token: data.access_token,
        refresh_token: data.refresh_token ?? undefined,
        expiry_date: data.expires_in
          ? Date.now() + data.expires_in * 1000
          : undefined,
      },
      email: me.mail ?? me.userPrincipalName ?? "unknown",
    };
  }

  async refreshOutlookTokens(
    refreshToken: string
  ): Promise<{ access_token: string; refresh_token?: string; expiry_date?: number }> {
    const res = await fetch(
      `https://login.microsoftonline.com/${this.outlookTenant}/oauth2/v2.0/token`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: process.env.OUTLOOK_CLIENT_ID ?? "",
          client_secret: process.env.OUTLOOK_CLIENT_SECRET ?? "",
          refresh_token: refreshToken,
          grant_type: "refresh_token",
        }).toString(),
      }
    );
    if (!res.ok) {
      const text = await res.text();
      throw Object.assign(new Error(`Outlook token refresh failed: ${res.status} ${text}`), { status: res.status });
    }
    const data = (await res.json()) as Record<string, any>;
    return {
      access_token: data.access_token,
      refresh_token: data.refresh_token ?? undefined,
      expiry_date: data.expires_in
        ? Date.now() + data.expires_in * 1000
        : undefined,
    };
  }

  /**
   * Get a valid Outlook access token, refreshing if expired.
   * Updates stored tokens when refreshed.
   */
  async getValidOutlookToken(connectorId: string): Promise<string> {
    return this.dedupeRefresh(connectorId, async () => {
      const connector = await this.get(connectorId);
      if (!connector || connector.provider !== "outlook") {
        throw new Error(`Invalid or missing Outlook connector: ${connectorId}`);
      }
      if (connector.status === "needs_reauth") throw new ReauthRequiredError(connectorId);

      const tokens = connector.tokens;
      const expiry = tokens.expiry_date ? Number(tokens.expiry_date) : 0;

      // If still valid, return current access token
      if (tokens.access_token && expiry > Date.now() + 60000) {
        return tokens.access_token;
      }

      // Need to refresh
      if (!tokens.refresh_token) {
        await this.markNeedsReauth(connectorId, "No refresh token saved");
        throw new ReauthRequiredError(connectorId);
      }

      const fresh = await this.refreshOrFlag(connectorId, () => this.refreshOutlookTokens(tokens.refresh_token));

      // Save updated tokens. Microsoft rotates the refresh token, so the new one
      // must be kept (the old one stops working); keep the old only if none came back.
      await this.save("outlook", {
        provider: "outlook",
        label: connector.label,
        email: connector.email,
        tokens: { ...fresh, refresh_token: fresh.refresh_token ?? tokens.refresh_token },
        connectedAt: connector.connectedAt,
      });

      return fresh.access_token;
    });
  }

  // ── Generic connector CRUD ──

  async save(
    provider: string,
    data: Omit<StoredConnector, "id">
  ): Promise<StoredConnector> {
    const id = await ConnectorStore.idFor(provider, data.email);
    // New tokens (a reconnect, or a refresh that had to be saved) replace any remembered one.
    this.accessTokens.delete(id);
    const { rows } = await this.pg.query(
      `INSERT INTO connectors (id, provider, label, email, credentials, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'active', NOW(), NOW())
       ON CONFLICT (id) DO UPDATE SET
         label = EXCLUDED.label,
         credentials = EXCLUDED.credentials,
         status = 'active',
         last_error = NULL,
         updated_at = NOW()
       RETURNING *`,
      // OAuth tokens and IMAP passwords are stored encrypted for their owner;
      // the column holds a JSON string ("mv1.…") instead of the object.
      [
        id,
        provider,
        await sealForCurrentUser("connectors.label", data.label),
        await sealForCurrentUser("connectors.email", data.email),
        JSON.stringify(await sealForCurrentUser(CREDENTIALS_AAD, JSON.stringify(data.tokens))),
      ]
    );
    return rowToConnector(rows[0]);
  }

  /**
   * A connector's id is "<provider>:<blind index of its address>", so it never
   * contains the address (which is stored encrypted in email/label).
   */
  static async idFor(provider: string, email: string): Promise<string> {
    return `${provider}:${await addressIndex("connectors.email", email)}`;
  }

  /** The connector for this provider and account address, if connected. */
  async getByEmail(provider: string, email: string): Promise<StoredConnector | undefined> {
    return this.get(await ConnectorStore.idFor(provider, email));
  }

  // Reads are memoized until anything is written (PostgresService.memo): the
  // scheduler asks for every account each minute, and that alone kept the
  // database from ever suspending.

  async get(id: string): Promise<StoredConnector | undefined> {
    const connector = await this.pg.memo(`connectors:get:${id}`, async () => {
      const { rows } = await this.pg.query(
        "SELECT * FROM connectors WHERE id = $1",
        [id]
      );
      if (rows.length === 0) return undefined;
      return rowToConnector(rows[0]);
    });
    return connector && this.withCheckedAt(connector);
  }

  async list(provider: string): Promise<StoredConnector[]> {
    const connectors = await this.pg.memo(`connectors:list:${provider}`, async () => {
      const { rows } = await this.pg.query(
        "SELECT * FROM connectors WHERE provider = $1 ORDER BY created_at ASC",
        [provider]
      );
      return Promise.all(rows.map(rowToConnector));
    });
    return connectors.map((c) => this.withCheckedAt(c));
  }

  async listAll(): Promise<StoredConnector[]> {
    const connectors = await this.pg.memo("connectors:listAll", async () => {
      const { rows } = await this.pg.query(
        "SELECT * FROM connectors ORDER BY provider, created_at ASC"
      );
      return Promise.all(rows.map(rowToConnector));
    });
    return connectors.map((c) => this.withCheckedAt(c));
  }

  /** Disconnects an account: its tokens, and the calendars copied from it (their events cascade). */
  async remove(id: string): Promise<void> {
    this.accessTokens.delete(id);
    this.checkedAt.delete(id);
    await this.pg.query("DELETE FROM calendars WHERE connector_id = $1", [id]);
    await this.pg.query("DELETE FROM calendar_accounts WHERE connector_id = $1", [id]);
    await this.pg.query("DELETE FROM connectors WHERE id = $1", [id]);
  }

  async markAttachmentsBackfilled(id: string): Promise<void> {
    await this.pg.query("UPDATE connectors SET attachments_backfilled_at = NOW() WHERE id = $1", [id]);
  }

  /** The account was just checked with its provider (see checkedAt). */
  async updateLastSyncAt(id: string): Promise<void> {
    const now = Date.now();
    const seen = this.checkedAt.get(id);
    const persistedAt = seen?.persistedAt ?? 0;
    this.checkedAt.set(id, { at: new Date(now).toISOString(), persistedAt });
    if (now - persistedAt < LAST_SYNC_PERSIST_MS) return;
    await this.pg.query(
      "UPDATE connectors SET last_sync_at = NOW() WHERE id = $1",
      [id]
    );
    this.checkedAt.set(id, { at: new Date(now).toISOString(), persistedAt: now });
  }

  getAppUrl(): string {
    return process.env.CORS_ORIGIN ?? "http://localhost:5173";
  }
}

const CREDENTIALS_AAD = "connectors.credentials";

/** How often a connector's last check is written to the database (the rest of the time it's kept in memory). */
const LAST_SYNC_PERSIST_MS = 6 * 60 * 60_000;

async function rowToConnector(row: any): Promise<StoredConnector> {
  // Encrypted rows hold a JSON string ("mv1.…"); rows from before encryption
  // hold the object itself until the startup backfill rewrites them.
  const creds =
    typeof row.credentials === "string"
      ? JSON.parse(await openForOwner(row.owner_id, CREDENTIALS_AAD, row.credentials))
      : row.credentials;
  return {
    id: row.id,
    provider: row.provider,
    label: await openForOwner(row.owner_id, "connectors.label", row.label ?? ""),
    email: await openForOwner(row.owner_id, "connectors.email", row.email ?? ""),
    tokens: creds,
    connectedAt: row.created_at?.toISOString?.() ?? row.created_at,
    lastSyncAt: row.last_sync_at
      ? (row.last_sync_at.toISOString?.() ?? row.last_sync_at)
      : null,
    status: row.status ?? "active",
    lastError: row.last_error ?? null,
    attachmentsBackfilledAt: row.attachments_backfilled_at ? new Date(row.attachments_backfilled_at).toISOString() : null,
  };
}
