import type { FacebookCredentials } from "./facebook.adapter";
import { MetaApi, type SendMessageBody } from "./meta-api";
import { normalizeGraphMessage, psidOf } from "./messenger-normalize";
import { sendTypeFor } from "./messenger-window";
import type { AdapterContext, PerformResult, PlatformAdapter, ThreadInfo } from "./platform";
import type { OutboxRow } from "./social-outbox";
import type { SocialItem } from "./social-types";

/** Conversations looked at per reconciliation (most recently active first). */
const RECONCILE_CONVERSATIONS = 25;

/**
 * Messenger (Phase 2): a Facebook Page's DMs. One social account per Page
 * with platform "messenger", next to the Page's "facebook" account for its
 * comments; both share the Page's connector (one Page token).
 *
 * Messages arrive by the Page webhook (messages, messaging_postbacks,
 * message_echoes, message_reads); poll() is the 15-minute reconciliation
 * and the 14-day backfill, through the Conversations API.
 *
 * Sends go through the Send API. The window is checked twice: when the
 * action is queued (SocialService.payloadFor) and again here at send time,
 * because a retry can come later than the first try.
 */
export class MessengerAdapter implements PlatformAdapter {
  readonly platform = "messenger" as const;
  readonly actions = ["dm"] as const;
  readonly pollEveryMs = 15 * 60_000;

  constructor(
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  api(ctx: AdapterContext): MetaApi {
    const c = ctx.credentials as FacebookCredentials;
    if (!c?.pageAccessToken) throw Object.assign(new Error("This Page has no access token; reconnect it"), { kind: "auth" });
    return new MetaApi(c.pageAccessToken, "messenger", this.fetchImpl);
  }

  async perform(ctx: AdapterContext, row: OutboxRow, thread: ThreadInfo): Promise<PerformResult> {
    if (row.kind !== "dm") throw Object.assign(new Error(`Messenger can't do "${row.kind}"`), { kind: "invalid" });
    const api = this.api(ctx);
    const p = row.payload;
    const psid = psidOf(thread.threadKey) ?? p.recipientId ?? thread.authorExternalId;
    if (!psid || !/^\d{1,40}$/.test(psid)) throw Object.assign(new Error("No one to send this to"), { kind: "invalid" });
    // Throws SocialRuleError once the 7 days are over (blocked, not retried).
    const type = sendTypeFor(thread.lastInboundAt, this.now());
    // `metadata` comes back on the echo: the outbox id, so the echo finds who sent it even before the send's answer is stored.
    const send = (message: SendMessageBody["message"]) => api.sendMessage(ctx.account.externalId, { recipient: { id: psid }, ...type, message });
    let last: string | undefined;
    // The Send API takes text or one attachment per message: an image and words go as two messages, image first.
    if (p.imageUrl) last = (await send({ attachment: { type: "image", payload: { url: p.imageUrl, is_reusable: true } }, metadata: row.id })).message_id;
    if (p.text) last = (await send({ text: p.text, metadata: row.id })).message_id;
    if (!last) throw Object.assign(new Error("Nothing to send"), { kind: "invalid" });
    return { platformId: last };
  }

  async poll(ctx: AdapterContext, since: Date): Promise<SocialItem[]> {
    const api = this.api(ctx);
    const pageId = ctx.account.externalId;
    const items: SocialItem[] = [];
    for (const conversation of await api.conversations(pageId, RECONCILE_CONVERSATIONS)) {
      // Most recently active first: once one is older than the cursor, so are the rest.
      if (conversation.updated_time && Date.parse(conversation.updated_time) < since.getTime()) break;
      const psid = conversation.participants?.data?.find((p) => p.id !== pageId)?.id;
      if (!psid) continue;
      for (const m of await api.conversationMessages(conversation.id)) {
        if (m.created_time && Date.parse(m.created_time) < since.getTime()) continue;
        const item = normalizeGraphMessage(pageId, psid, m);
        if (item) items.push(item);
      }
    }
    return items;
  }
}
