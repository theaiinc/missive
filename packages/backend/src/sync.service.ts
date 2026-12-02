import { safeError } from "./log-safe";
import { Injectable, Optional } from "@nestjs/common";
import { google } from "googleapis";
import {
  ConnectorStore,
  ReauthRequiredError,
  type StoredConnector,
} from "./connector.store";
import {
  MAX_ATTACHMENT_BYTES,
  StorageService,
  type IncomingAttachment,
} from "./storage/storage.service";
import { RuleService } from "./rule.service";
import { EventEmitter2 } from "@nestjs/event-emitter";
import type { Missive } from "@theaiinc/missive-core";
import { graphAddresses, parseAddressList } from "./addresses";
import { WebhookService } from "./webhook.service";

/**
 * A sync result for an account the provider no longer lets us in to.
 * `newlyFlagged` is true only on the sync that found out, so callers can
 * announce it once rather than on every tick.
 */
function reauthResult(
  reason: string | null | undefined,
  newlyFlagged: boolean,
) {
  return {
    error: reason || "Reconnect required",
    needsReauth: true,
    newlyFlagged,
  };
}

/**
 * What each account's mailbox looked like at its last complete sync (Gmail's
 * history id, Outlook's newest message ids), by connector id. A check that
 * finds the same mailbox stops there: no messages listed, nothing asked of
 * the database. That's what lets mail be checked every minute. Kept in
 * memory: after a restart every account syncs once in full.
 */
export const mailboxSeen = new Map<string, string>();

/** How often backfillAttachments looks over a Gmail account again. */
const GMAIL_BACKFILL_EVERY_MS = 24 * 60 * 60_000;

@Injectable()
export class SyncService {
  constructor(
    private readonly store: ConnectorStore,
    private readonly storage: StorageService,
    private readonly rules: RuleService,
    private readonly eventEmitter: EventEmitter2,
    @Optional() webhooks?: WebhookService,
  ) {
    // Gmail mail already stored (a rule matching later, on re-evaluation)
    // can still have its raw source fetched for a webhook action.
    webhooks?.registerRawResolver("gmail", (missive) => this.gmailRawFor(missive));
  }

  /** The raw source of a stored Gmail message, from its account (null if the account is gone). */
  private async gmailRawFor(missive: Missive): Promise<Buffer | null> {
    if (!missive.accountEmail || !missive.providerMessageId) return null;
    const connector = await this.store.getByEmail("gmail", missive.accountEmail);
    if (!connector || connector.status === "needs_reauth") return null;
    const oauth2 = this.store.createOAuth2Client();
    oauth2.setCredentials({ access_token: await this.store.getValidGmailToken(connector.id) });
    return gmailRaw(google.gmail({ version: "v1", auth: oauth2 as any }), missive.providerMessageId);
  }

  /** Sync all Gmail accounts, or a specific one by email. */
  async syncGmail(email?: string): Promise<Record<string, any>> {
    let accounts: StoredConnector[];

    if (email) {
      const account = await this.store.getByEmail("gmail", email);
      accounts = account ? [account] : [];
    } else {
      accounts = await this.store.list("gmail");
    }

    if (accounts.length === 0) {
      return {};
    }

    const results: Record<string, any> = {};

    for (const connector of accounts) {
      try {
        if (connector.status === "needs_reauth") {
          results[connector.email] = reauthResult(connector.lastError, false);
          continue;
        }

        // Refreshes (and saves) the tokens when expired; marks the account for
        // reconnecting if the provider refuses the refresh token.
        const oauth2 = this.store.createOAuth2Client();
        oauth2.setCredentials({
          access_token: await this.store.getValidGmailToken(connector.id),
        });

        const gmail = google.gmail({ version: "v1", auth: oauth2 as any });

        // Any change to the mailbox (new mail above all) moves its history id.
        const profile = await gmail.users.getProfile({ userId: "me" });
        const mark = String(profile.data.historyId ?? "");
        const seen = mailboxSeen.get(connector.id);
        // The history id also moves when mail is read, labelled or sent;
        // only something arriving in the inbox needs the database.
        if (mark && seen && (seen === mark || !(await inboxGained(gmail, seen)))) {
          mailboxSeen.set(connector.id, mark);
          results[connector.email] = { synced: 0, unchanged: true };
          // Checked just now, so Settings says so.
          await this.store.updateLastSyncAt(connector.id).catch(() => {});
          continue;
        }

        const listRes = await gmail.users.messages.list({
          userId: "me",
          maxResults: 50,
          q: "in:inbox",
        });

        const messages = listRes.data.messages ?? [];
        let synced = 0;
        // One query for the whole list: those stored with a real body need nothing.
        const settled = await this.storage.settledMissiveIds(messages.map((m) => m.id!));

        for (const msg of messages) {
          if (settled.has(msg.id!)) continue;
          if (
            (await this.importGmailMessage(gmail, connector, msg.id!, true)) ===
            "new"
          )
            synced++;
        }

        results[connector.email] = { synced };
        if (mark) mailboxSeen.set(connector.id, mark);

        // Track last sync time
        await this.store.updateLastSyncAt(connector.id).catch(() => {});
      } catch (err) {
        console.error("Gmail sync error:", safeError(err));
        results[connector.email] =
          err instanceof ReauthRequiredError
            ? reauthResult(err.message, true)
            : { error: "Sync failed" };
      }
    }

    return results;
  }

  /**
   * Stores one Gmail message (or repairs one whose body came in empty), runs
   * rules on it and adds it to its thread. "new" when it wasn't stored before.
   */
  private async importGmailMessage(
    gmail: ReturnType<typeof google.gmail>,
    connector: StoredConnector,
    id: string,
    announce: boolean,
  ): Promise<"new" | "repaired" | "skipped"> {
    const msg = { id };
    const existing = await this.storage.getMissiveSyncState(msg.id!);
    // New means never stored. A stored message is fetched again only to
    // repair a body that came in empty; that repair keeps its read state
    // and isn't counted, announced, re-run through rules or re-added to
    // its thread. (Skipping only when bodyHtml was present re-fetched every
    // plain-text email on each sync, reported it as new and reset it to
    // unread.)
    if (existing && !existing.needsBodyRepair) return "skipped";
    const isNew = !existing;

    const detail = await gmail.users.messages.get({
      userId: "me",
      id: msg.id!,
      format: "full",
    });

    const labels = detail.data.labelIds ?? [];
    const headers = detail.data.payload?.headers ?? [];
    const header = (name: string) =>
      headers.find((h) => h.name === name)?.value ?? undefined;

    const subject = header("Subject");
    const fromRaw = header("From") ?? "";
    const fromMatch = fromRaw.match(/^(?:"?([^"]*)"?\s)?<?([^>]+)>?$/);
    const dateRaw = header("Date");
    const toRaw = header("To") ?? "";

    // ── Extract bodies ──
    const parts = flattenParts(detail.data.payload);
    const textPart = parts.find((p) => p.mimeType === "text/plain");
    const htmlPart = parts.find((p) => p.mimeType === "text/html");

    // Decode body from inline data or fetch via attachment API
    let bodyHtml = await this.decodeGmailBody(htmlPart, gmail, msg.id!);
    const textBody = await this.decodeGmailBody(textPart, gmail, msg.id!);
    const htmlWithCids = bodyHtml;

    if (bodyHtml) {
      bodyHtml = await this.inlineCidImages(bodyHtml, parts, gmail, msg.id!);
    }

    const body = textBody || (bodyHtml ? stripHtml(bodyHtml) : "(no content)");

    // ── Thread ──
    const providerThreadId = detail.data.threadId ?? msg.id!;

    let thread = await this.storage.getThread(providerThreadId);
    if (!thread) {
      thread = {
        id: providerThreadId,
        provider: "gmail",
        providerThreadId,
        subject,
        participants: [],
        messageCount: 0,
        missiveIds: [],
        lastActivityAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await this.storage.saveThread(thread);
    }

    const missive: Missive = {
      id: msg.id!,
      threadId: providerThreadId,
      channel: "email",
      direction: "inbound",
      provider: "gmail",
      providerMessageId: msg.id!,
      subject,
      body: body || "(no content)",
      bodyHtml,
      from: {
        name: fromMatch?.[1],
        address: fromMatch?.[2] ?? fromRaw,
      },
      replyTo: parseAddressList(header("Reply-To")),
      cc: parseAddressList(header("Cc")),
      bcc: parseAddressList(header("Bcc")),
      to: toRaw.split(",").map((addr: string) => ({
        address: addr.trim(),
      })),
      // New mail takes Gmail's read state (read there already means read here).
      status:
        existing?.status ??
        (detail.data.labelIds?.includes("UNREAD") === false
          ? "read"
          : "unread"),
      accountEmail: connector.email,
      // Mail found outside Gmail's inbox (by search) keeps its place: spam
      // stays spam, archived stays archived. The sync itself lists the inbox.
      folder: labels.includes("SPAM")
        ? "spam"
        : labels.includes("INBOX")
          ? "inbox"
          : "archived",
      receivedAt: dateRaw
        ? new Date(dateRaw).toISOString()
        : new Date().toISOString(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    await this.storage.saveMissive(missive);
    await this.saveGmailAttachments(
      gmail,
      msg.id!,
      missive.id,
      parts,
      htmlWithCids,
    );
    if (!isNew) return "repaired";

    // Apply rules to the newly synced missive. The raw message is fetched
    // only if a webhook action needs it.
    await this.rules.run(missive, () => gmailRaw(gmail, msg.id!));

    if (!thread.missiveIds.includes(missive.id))
      thread.missiveIds.push(missive.id);
    thread.messageCount = thread.missiveIds.length;
    thread.lastActivityAt = new Date().toISOString();
    await this.storage.saveThread(thread);

    // Old mail brought in by a search isn't "new mail": no notification.
    if (announce) {
      this.eventEmitter.emit("missive.received", {
        type: "missive.received",
        timestamp: new Date().toISOString(),
        payload: missive,
      });
    }
    return "new";
  }

  /**
   * Searches the connected Gmail accounts themselves (all mail but trash) and
   * stores matches Missive doesn't have yet: the sync only fetches the newest
   * inbox mail, so older or archived mail is found the first time it's
   * searched for. Returns how many messages were added.
   */
  async importGmailMatches(text: string, limit = 25): Promise<number> {
    let added = 0;
    for (const connector of await this.store.list("gmail")) {
      if (connector.status === "needs_reauth") continue;
      try {
        const oauth2 = this.store.createOAuth2Client();
        oauth2.setCredentials({
          access_token: await this.store.getValidGmailToken(connector.id),
        });
        const gmail = google.gmail({ version: "v1", auth: oauth2 as any });
        const res = await gmail.users.messages.list({
          userId: "me",
          maxResults: limit,
          q: text,
          includeSpamTrash: false,
        });
        for (const m of res.data.messages ?? []) {
          if (
            (await this.importGmailMessage(gmail, connector, m.id!, false)) ===
            "new"
          )
            added++;
        }
      } catch (err) {
        console.error("Gmail search import error:", safeError(err));
      }
    }
    return added;
  }

  /** Sync Outlook / Microsoft 365 accounts */
  async syncOutlook(email?: string): Promise<Record<string, any>> {
    let accounts: StoredConnector[];

    if (email) {
      const account = await this.store.getByEmail("outlook", email);
      accounts = account ? [account] : [];
    } else {
      accounts = await this.store.list("outlook");
    }

    if (accounts.length === 0) {
      return {};
    }

    const results: Record<string, any> = {};

    for (const connector of accounts) {
      try {
        if (connector.status === "needs_reauth") {
          results[connector.email] = reauthResult(connector.lastError, false);
          continue;
        }

        // Refreshes and saves the tokens (including a rotated refresh token) when expired.
        const accessToken = await this.store.getValidOutlookToken(connector.id);

        const headers: Record<string, string> = {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        };

        // Fetch messages from Graph API
        const listRes = await fetch(
          "https://graph.microsoft.com/v1.0/me/messages?$top=10&$filter=isDraft eq false&$orderby=receivedDateTime desc",
          { headers },
        );
        if (!listRes.ok) {
          const text = await listRes.text();
          throw new Error(`Graph API list error: ${listRes.status} ${text}`);
        }
        const listData = (await listRes.json()) as { value?: any[] };
        const messages: any[] = listData.value ?? [];
        let synced = 0;

        // The same newest messages as last time: nothing new, nothing to ask the database.
        const mark = messages.map((m) => m.id).join(",");
        if (mailboxSeen.get(connector.id) === mark) {
          results[connector.email] = { synced: 0, unchanged: true };
          // Checked just now, so Settings says so.
          await this.store.updateLastSyncAt(connector.id).catch(() => {});
          continue;
        }
        const stored = await this.storage.existingMissiveIds(messages.map((m) => m.id));

        for (const msg of messages) {
          if (stored.has(msg.id)) continue;

          const subject = msg.subject ?? "";
          const fromRaw = msg.from?.emailAddress?.address ?? "";
          const fromName = msg.from?.emailAddress?.name ?? "";
          const dateRaw = msg.receivedDateTime;
          const toRaw = msg.toRecipients
            ?.map((r: any) => r.emailAddress?.address)
            .filter(Boolean)
            .join(", ");

          // Fetch full message body
          const detailRes = await fetch(
            `https://graph.microsoft.com/v1.0/me/messages/${msg.id}?$select=id,body,bodyPreview`,
            { headers },
          );
          const detail = (await detailRes.json()) as {
            body?: { contentType?: string; content?: string };
            bodyPreview?: string;
          };
          const htmlBody =
            detail.body?.contentType === "html"
              ? detail.body.content
              : undefined;
          const plainBody =
            detail.body?.contentType === "text"
              ? detail.body.content
              : (detail.bodyPreview ?? "");

          const providerThreadId = msg.conversationId ?? msg.id;

          let thread = await this.storage.getThread(providerThreadId);
          if (!thread) {
            thread = {
              id: providerThreadId,
              provider: "outlook",
              providerThreadId,
              subject,
              participants: [],
              messageCount: 0,
              missiveIds: [],
              lastActivityAt: new Date().toISOString(),
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            };
            await this.storage.saveThread(thread);
          }

          const missive: Missive = {
            id: msg.id,
            threadId: providerThreadId,
            channel: "email",
            direction: msg.internetMessageHeaders?.find(
              (h: any) => h.name === "message-id",
            )
              ? "inbound"
              : "outbound",
            provider: "outlook",
            providerMessageId: msg.id,
            subject,
            body: htmlBody ? stripHtml(htmlBody) : plainBody || "(no content)",
            bodyHtml: htmlBody,
            from: {
              name: fromName || undefined,
              address: fromRaw,
            },
            replyTo: (msg.replyTo ?? [])
              .map(
                (r: {
                  emailAddress?: { address?: string; name?: string };
                }) => ({
                  address: (r.emailAddress?.address ?? "").toLowerCase(),
                  ...(r.emailAddress?.name
                    ? { name: r.emailAddress.name }
                    : {}),
                }),
              )
              .filter((r: { address: string }) => r.address.includes("@")),
            cc: graphAddresses(msg.ccRecipients),
            bcc: graphAddresses(msg.bccRecipients),
            to: toRaw
              ? toRaw
                  .split(",")
                  .map((addr: string) => ({ address: addr.trim() }))
              : [],
            status: "unread",
            accountEmail: connector.email,
            receivedAt: dateRaw
              ? new Date(dateRaw).toISOString()
              : new Date().toISOString(),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };

          await this.storage.saveMissive(missive);
          if (msg.hasAttachments)
            await this.saveOutlookAttachments(headers, msg.id, missive.id);

          // Apply rules to the newly synced missive (no raw source from
          // Outlook here: a webhook action is skipped, with a warning).
          await this.rules.run(missive);

          if (!thread.missiveIds.includes(missive.id))
            thread.missiveIds.push(missive.id);
          thread.messageCount = thread.missiveIds.length;
          thread.lastActivityAt = new Date().toISOString();
          await this.storage.saveThread(thread);

          this.eventEmitter.emit("missive.received", {
            type: "missive.received",
            timestamp: new Date().toISOString(),
            payload: missive,
          });

          synced++;
        }

        results[connector.email] = { synced };
        mailboxSeen.set(connector.id, mark);

        // Track last sync time
        await this.store.updateLastSyncAt(connector.id).catch(() => {});
      } catch (err) {
        console.error("Outlook sync error:", safeError(err));
        results[connector.email] =
          err instanceof ReauthRequiredError
            ? reauthResult(err.message, true)
            : { error: "Sync failed" };
      }
    }

    return results;
  }

  /**
   * Decode a Gmail message part body — handles both inline data and
   * attachmentId (used when the body is too large for inline storage).
   */
  private async decodeGmailBody(
    part:
      | {
          mimeType: string;
          body?: { data?: string; attachmentId?: string; size?: number };
        }
      | undefined,
    gmail: ReturnType<typeof google.gmail>,
    messageId: string,
  ): Promise<string | undefined> {
    if (!part?.body) return undefined;
    // When data is present inline (no attachmentId) — decode directly
    if (part.body.data && !part.body.attachmentId) {
      return Buffer.from(part.body.data, "base64url").toString("utf-8");
    }
    // When the body is stored as an attachment (common for large/complex HTML)
    const attId = part.body.attachmentId;
    if (attId) {
      try {
        const attRes = await gmail.users.messages.attachments.get({
          userId: "me",
          messageId,
          id: attId,
        });
        const attData = (attRes.data as any).data;
        if (attData && typeof attData === "string") {
          return Buffer.from(attData, "base64url").toString("utf-8");
        }
      } catch {
        // fall through
      }
    }
    return undefined;
  }

  /**
   * Re-runnable recovery for files on mail synced before Missive kept
   * attachments. Each scheduler run checks Gmail's attachment-bearing messages
   * that have no stored files, so partial or previously skipped runs recover later.
   * A failure leaves the account for the next run. A Gmail account is checked
   * at most once a day (GMAIL_BACKFILL_EVERY_MS): each check looks up hundreds
   * of messages, and every 5 minutes that alone kept the database busy.
   */
  async backfillAttachments(): Promise<void> {
    for (const c of await this.store.list("gmail")) {
      if (c.status === "needs_reauth") continue;
      if (c.attachmentsBackfilledAt && Date.now() - Date.parse(c.attachmentsBackfilledAt) < GMAIL_BACKFILL_EVERY_MS) continue;
      try {
        const oauth2 = this.store.createOAuth2Client();
        oauth2.setCredentials({
          access_token: await this.store.getValidGmailToken(c.id),
        });
        const gmail = google.gmail({ version: "v1", auth: oauth2 as any });
        let pageToken: string | undefined;
        let scanned = 0;
        let filled = 0;
        for (let page = 0; page < 20; page++) {
          const list = await gmail.users.messages.list({
            userId: "me",
            q: "has:attachment newer_than:1y",
            maxResults: 100,
            ...(pageToken ? { pageToken } : {}),
          });
          for (const { id } of list.data.messages ?? []) {
            if (!id || !(await this.storage.missiveExists(id))) continue;
            if ((await this.storage.listAttachments([id])).length) continue;
            scanned++;
            const detail = await gmail.users.messages.get({
              userId: "me",
              id,
              format: "full",
            });
            const parts = flattenParts(detail.data.payload);
            const html = await this.decodeGmailBody(
              parts.find((p) => p.mimeType === "text/html"),
              gmail,
              id,
            );
            filled += await this.saveGmailAttachments(
              gmail,
              id,
              id,
              parts,
              html,
            );
          }
          pageToken = list.data.nextPageToken ?? undefined;
          if (!pageToken) break;
        }
        await this.store.markAttachmentsBackfilled(c.id);
        if (scanned)
          console.log(
            `Attachments backfill: checked ${scanned} Gmail message(s), saved ${filled} file(s)`,
          );
        if (filled)
          console.log(
            `Attachments backfill: ${filled} file(s) for a Gmail account`,
          );
      } catch (e) {
        console.error("Gmail attachments backfill error:", safeError(e));
      }
    }
    for (const c of await this.store.list("outlook")) {
      if (c.status === "needs_reauth" || c.attachmentsBackfilledAt) continue;
      try {
        const headers = {
          Authorization: `Bearer ${await this.store.getValidOutlookToken(c.id)}`,
          "Content-Type": "application/json",
        };
        const res = await fetch(
          "https://graph.microsoft.com/v1.0/me/messages?$filter=hasAttachments eq true&$top=200&$select=id",
          { headers },
        );
        if (!res.ok) throw new Error(`Graph API list error: ${res.status}`);
        let filled = 0;
        for (const { id } of (
          (await res.json()) as { value?: { id: string }[] }
        ).value ?? []) {
          if (
            !(await this.storage.missiveExists(id)) ||
            (await this.storage.listAttachments([id])).length
          )
            continue;
          filled += await this.saveOutlookAttachments(headers, id, id);
        }
        await this.store.markAttachmentsBackfilled(c.id);
        if (filled)
          console.log(
            `Attachments backfill: ${filled} file(s) for an Outlook account`,
          );
      } catch (e) {
        console.error("Outlook attachments backfill error:", safeError(e));
      }
    }
  }

  /**
   * Keeps an Outlook message's files. Inline pictures and attached Outlook
   * items or links (no contentBytes) aren't files to download.
   */
  async saveOutlookAttachments(
    headers: Record<string, string>,
    messageId: string,
    missiveId: string,
  ): Promise<number> {
    try {
      const res = await fetch(
        `https://graph.microsoft.com/v1.0/me/messages/${messageId}/attachments`,
        { headers },
      );
      if (!res.ok)
        throw new Error(`Graph API attachments error: ${res.status}`);
      const { value = [] } = (await res.json()) as {
        value?: {
          name?: string;
          contentType?: string;
          size?: number;
          isInline?: boolean;
          contentBytes?: string;
        }[];
      };
      const files: IncomingAttachment[] = value
        .filter(
          (a) =>
            a.contentBytes &&
            !a.isInline &&
            (a.size ?? 0) <= MAX_ATTACHMENT_BYTES,
        )
        .map((a) => ({
          filename: a.name || "attachment",
          mimeType: a.contentType || "application/octet-stream",
          content: Buffer.from(a.contentBytes!, "base64"),
        }));
      await this.storage.saveAttachments(missiveId, files);
      return files.length;
    } catch (e) {
      console.warn("Outlook attachment fetch error:", safeError(e));
      return 0;
    }
  }

  /**
   * Keeps a Gmail message's files (attachments.ts for other providers). Parts
   * the HTML shows through cid: links are inline pictures, not attachments.
   */
  async saveGmailAttachments(
    gmail: ReturnType<typeof google.gmail>,
    messageId: string,
    missiveId: string,
    parts: any[],
    html: string | undefined,
  ): Promise<number> {
    const files: IncomingAttachment[] = [];
    const attachmentParts = flattenParts(parts);
    for (const p of attachmentParts) {
      const filename = decodeGmailFilename(p);
      const hasData = Boolean(p.body?.attachmentId || p.body?.data);
      if (!filename) {
        console.warn(
          `Gmail attachment skipped: missing filename (mime=${p.mimeType || "unknown"})`,
        );
        continue;
      }
      if (!hasData) {
        console.warn(
          `Gmail attachment skipped: missing data (filename=${filename})`,
        );
        continue;
      }
      if ((p.body.size ?? 0) > MAX_ATTACHMENT_BYTES) {
        console.warn(
          `Gmail attachment skipped: exceeds size limit (filename=${filename}, size=${p.body.size})`,
        );
        continue;
      }
      const cid = (
        p.headers?.find(
          (h: { name?: string }) => h.name?.toLowerCase() === "content-id",
        )?.value ?? ""
      ).replace(/^<|>$/g, "");
      if (cid && html?.includes(`cid:${cid}`)) {
        console.warn(
          `Gmail attachment skipped: inline Content-ID (filename=${filename}, cid=${cid})`,
        );
        continue;
      }
      try {
        const data = p.body.attachmentId
          ? (
              await gmail.users.messages.attachments.get({
                userId: "me",
                messageId,
                id: p.body.attachmentId,
              })
            ).data.data
          : p.body.data;
        if (!data) {
          console.warn(
            `Gmail attachment skipped: empty downloaded data (filename=${filename})`,
          );
          continue;
        }
        files.push({
          filename,
          mimeType: p.mimeType || "application/octet-stream",
          content: Buffer.from(data, "base64url"),
        });
      } catch (e) {
        console.warn(
          `Gmail attachment skipped: download failed (filename=${filename})`,
          safeError(e),
        );
      }
    }
    await this.storage.saveAttachments(missiveId, files);
    return files.length;
  }

  private async inlineCidImages(
    html: string,
    parts: {
      mimeType: string;
      body?: { data?: string; attachmentId?: string };
      filename?: string;
      headers?: { name: string; value: string }[];
    }[],
    gmail: ReturnType<typeof google.gmail>,
    messageId: string,
  ): Promise<string> {
    const cidRegex = /cid:([^\s"'>]+)/g;
    let result = html;
    const matches = html.matchAll(cidRegex);

    for (const match of matches) {
      const cid = match[1]!;
      // Find attachment with matching Content-ID
      const attachment = parts.find((p) => {
        const contentIdHeader = p.headers?.find(
          (h) => h.name?.toLowerCase() === "content-id",
        );
        if (!contentIdHeader?.value) return false;
        const v: string = contentIdHeader.value;
        return v.includes(cid) || v === `<${cid}>`;
      });

      if (attachment?.body?.attachmentId) {
        try {
          const attRes = await gmail.users.messages.attachments.get({
            userId: "me",
            messageId,
            id: attachment.body.attachmentId,
          });
          const attData = attRes.data;
          const rawData = (attData as any).data;
          if (rawData && typeof rawData === "string") {
            const mime = attachment.mimeType || "image/png";
            const standard = rawData.replace(/-/g, "+").replace(/_/g, "/");
            result = result.replaceAll(
              `cid:${cid}`,
              `data:${mime};base64,${standard}`,
            );
          }
        } catch {
          // skip failed image inlining
        }
      }
    }

    return result;
  }
}

/** Recursively flatten MIME parts */
function decodeGmailFilename(part: any): string | undefined {
  const direct = typeof part.filename === "string" ? part.filename : "";
  const headers = part.headers ?? [];
  const disposition =
    headers.find(
      (h: { name?: string }) => h.name?.toLowerCase() === "content-disposition",
    )?.value ?? "";
  const encoded = disposition.match(/filename\*=([^;]+)/i)?.[1]?.trim();
  const value = encoded || direct;
  if (!value) return undefined;
  const match = value.match(/^([^']*)''(.+)$/);
  let decoded = match ? match[2] : value.replace(/^\"|\"$/g, "");
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // Preserve the original value when a provider sends malformed percent escapes.
  }
  // Gmail may expose RFC 2047 encoded names in either filename or filename*.
  decoded = decoded.replace(
    /=\?([^?]+)\?([bBqQ])\?([^?]+)\?=/g,
    (_full: string, charset: string, encoding: string, encodedText: string) => {
      try {
        if (encoding.toLowerCase() === "b") {
          const supportedCharset = Buffer.isEncoding(charset)
            ? charset
            : "utf8";
          return Buffer.from(encodedText, "base64").toString(supportedCharset);
        }
        return encodedText
          .replace(/_/g, " ")
          .replace(/=([0-9a-f]{2})/gi, (_: string, hex: string) =>
            String.fromCharCode(parseInt(hex, 16)),
          );
      } catch {
        return encodedText;
      }
    },
  );
  return decoded || undefined;
}

/**
 * Whether anything reached the inbox since history id `since`: a new message,
 * or one moved (back) there. True when Gmail can't say (an old history id),
 * so the caller looks at the inbox itself.
 */
export async function inboxGained(gmail: ReturnType<typeof google.gmail>, since: string): Promise<boolean> {
  try {
    const res = await gmail.users.history.list({
      userId: "me",
      startHistoryId: since,
      labelId: "INBOX",
      historyTypes: ["messageAdded", "labelAdded"],
      maxResults: 100,
    });
    if (res.data.nextPageToken) return true;
    return (res.data.history ?? []).some(
      (h) => (h.messagesAdded?.length ?? 0) > 0 || (h.labelsAdded ?? []).some((l) => l.labelIds?.includes("INBOX")),
    );
  } catch {
    return true;
  }
}

/**
 * A Gmail message's RFC822 source (format=raw, base64url), byte for byte as
 * Gmail keeps it: what arrived, with Gmail's own trace headers on top.
 */
async function gmailRaw(gmail: ReturnType<typeof google.gmail>, id: string): Promise<Buffer | null> {
  const res = await gmail.users.messages.get({ userId: "me", id, format: "raw" });
  return res.data.raw ? Buffer.from(res.data.raw, "base64url") : null;
}

function flattenParts(payload: any): any[] {
  if (Array.isArray(payload))
    return payload.flatMap((part) => flattenParts(part));
  const parts: any[] = [];
  if (!payload) return parts;

  // Always include leaf parts (text/plain, text/html) and multipart containers
  if (payload.mimeType && (payload.body || payload.parts)) {
    parts.push(payload);
  }
  if (payload.parts) {
    for (const p of payload.parts) {
      parts.push(...flattenParts(p));
    }
  }
  return parts;
}

/** Minimal HTML-to-text: strip tags, decode common entities */
function stripHtml(html: string): string {
  return html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<\/div>/gi, "\n")
    .replace(/<\/tr>/gi, "\n")
    .replace(/<\/td>/gi, "\t")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
