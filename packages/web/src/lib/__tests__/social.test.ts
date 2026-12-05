import { describe, expect, it } from "vitest";
import {
  canDeleteMessage,
  deletesOwnOnly,
  canPrivateReply,
  formatRemaining,
  groupAccounts,
  lastSeenId,
  messagingWindow,
  newClientKey,
  quotaLabel,
  textLimit,
  threadActions,
  unreadCount,
  webhookLabel,
  windowLabel,
  type SocialAccount,
  type SocialInbox,
} from "../social";

const NOW = Date.parse("2026-12-05T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

describe("messaging window timer", () => {
  it("is open for 24 h after the person's last message", () => {
    const w = messagingWindow("dm", hoursAgo(20), NOW);
    expect(w).toMatchObject({ state: "open", remainingMs: 4 * 3_600_000 });
    expect(windowLabel(w)).toBe("4h 0m left to reply");
  });

  it("allows only a human agent reply between 24 h and 7 days", () => {
    const w = messagingWindow("dm", hoursAgo(30), NOW);
    expect(w.state).toBe("human_agent");
    expect(windowLabel(w)).toBe("Past 24 h: human agent reply only, 5d 18h left");
  });

  it("closes after 7 days, or when the person never wrote", () => {
    expect(messagingWindow("dm", hoursAgo(24 * 7 + 1), NOW)).toEqual({ state: "closed" });
    expect(messagingWindow("dm", null, NOW)).toEqual({ state: "closed" });
    expect(windowLabel({ state: "closed" })).toBe("Reply window closed");
  });

  it("doesn't apply to comments", () => {
    expect(messagingWindow("comment", hoursAgo(1000), NOW)).toEqual({ state: "none" });
    expect(windowLabel({ state: "none" })).toBeNull();
  });

  it("formats what's left", () => {
    expect(formatRemaining(4 * 60_000)).toBe("4m");
    expect(formatRemaining(-1)).toBe("0m");
    expect(formatRemaining(26 * 3_600_000 + 5 * 60_000)).toBe("1d 2h");
  });
});

describe("private replies", () => {
  it("allows one within 7 days of the comment", () => {
    expect(canPrivateReply(hoursAgo(24), null, NOW)).toBe(true);
    expect(canPrivateReply(hoursAgo(24), hoursAgo(1), NOW)).toBe(false);
    expect(canPrivateReply(hoursAgo(24 * 8), null, NOW)).toBe(false);
  });
});

describe("helpers", () => {
  it("makes a distinct, server-acceptable key per compose", () => {
    const a = newClientKey();
    expect(a).toMatch(/^[\w-]{8,100}$/);
    expect(newClientKey()).not.toBe(a);
  });

  it("counts unread across accounts and posts", () => {
    const t = (unread: number) => ({ unread }) as SocialInbox["accounts"][number]["posts"][number]["threads"][number];
    const inbox = { accounts: [{ posts: [{ threads: [t(2), t(0)] }, { threads: [t(1)] }] }, { posts: [] }] } as unknown as SocialInbox;
    expect(unreadCount(inbox)).toBe(3);
    expect(unreadCount(undefined)).toBe(0);
  });
});

describe("lastSeenId (Messenger read receipts)", () => {
  const msgs = [
    { id: "a", direction: "inbound", receivedAt: "2026-12-05T08:00:00Z" },
    { id: "b", direction: "outbound", receivedAt: "2026-12-05T08:01:00Z" },
    { id: "c", direction: "outbound", receivedAt: "2026-12-05T08:03:00Z" },
  ] as const;
  it("marks the last outbound message sent before the read watermark", () => {
    expect(lastSeenId([...msgs], "2026-12-05T08:02:00Z")).toBe("b");
    expect(lastSeenId([...msgs], "2026-12-05T08:05:00Z")).toBe("c");
  });
  it("marks nothing without a receipt or before any outbound", () => {
    expect(lastSeenId([...msgs], null)).toBeNull();
    expect(lastSeenId([...msgs], "2026-12-05T08:00:30Z")).toBeNull();
  });
});

describe("Instagram in the UI", () => {
  const account = (id: string, platform: SocialAccount["platform"], externalId: string, state: SocialAccount["state"] = {}): SocialAccount => ({
    id,
    platform,
    name: id,
    externalId,
    status: "active",
    lastError: null,
    subscribedAt: null,
    webhookExpiresAt: null,
    backfilledAt: null,
    cursorAt: null,
    state,
  });

  it("lists an Instagram account under the Page it's linked to", () => {
    const rows = groupAccounts([
      account("fb", "facebook", "100"),
      account("ig", "instagram", "178", { pageId: "100", username: "bugmole" }),
      account("ms", "messenger", "100"),
      account("fb2", "facebook", "200"),
      account("ig-orphan", "instagram", "179", { pageId: "999" }),
    ]);
    expect(rows.map((r) => [r.account.id, r.under?.id ?? null])).toEqual([
      ["fb", null],
      ["ms", null],
      ["ig", "ms"],
      ["fb2", null],
      ["ig-orphan", null],
    ]);
  });

  it("narrows an Instagram account's actions per thread, with no like", () => {
    const actions = ["reply", "private_reply", "hide", "delete", "dm"] as const;
    expect(threadActions([...actions], "comment")).toEqual(["reply", "private_reply", "hide", "delete"]);
    expect(threadActions([...actions], "dm")).toEqual(["dm"]);
    expect(threadActions([...actions], "comment")).not.toContain("like");
  });

  it("caps Instagram text where the platform does", () => {
    expect(textLimit("instagram", "dm")).toBe(1000);
    expect(textLimit("instagram", "private_reply")).toBe(1000);
    expect(textLimit("instagram", "reply")).toBe(2200);
    expect(textLimit("facebook", "reply")).toBeUndefined();
  });
});

describe("YouTube in the UI", () => {
  const yt = (state: SocialAccount["state"]) => ({ platform: "youtube" as const, state });

  it("shows today's quota spend and how full it is", () => {
    expect(quotaLabel(yt({ quotaDay: "2026-12-05", quotaUsed: 1234, quotaLimit: 10_000 }), NOW)).toEqual({ text: "1,234 of 10,000 quota units today", ratio: 0.1234, exhausted: false });
    expect(quotaLabel(yt({ quotaDay: "2026-12-05", quotaUsed: 0, quotaLimit: 10_000 }), NOW)).toMatchObject({ ratio: 0, exhausted: false });
  });

  it("says when the quota is used up, by the count or by Google's quotaExceeded", () => {
    expect(quotaLabel(yt({ quotaUsed: 10_000, quotaLimit: 10_000 }), NOW)).toMatchObject({ exhausted: true, ratio: 1, text: expect.stringMatching(/used up.*midnight Pacific/) });
    expect(quotaLabel(yt({ quotaUsed: 300, quotaLimit: 10_000, quotaBlockedUntil: hoursAgo(-3) }), NOW)).toMatchObject({ exhausted: true });
    expect(quotaLabel(yt({ quotaUsed: 300, quotaLimit: 10_000, quotaBlockedUntil: hoursAgo(3) }), NOW)).toMatchObject({ exhausted: false });
  });

  it("shows nothing for other platforms, or before the server reports a limit", () => {
    expect(quotaLabel({ platform: "facebook", state: { quotaUsed: 5, quotaLimit: 10 } }, NOW)).toBeNull();
    expect(quotaLabel(yt({}), NOW)).toBeNull();
  });

  it("caps YouTube comments at 10,000 characters and keeps reply, hide and delete on comment threads", () => {
    expect(textLimit("youtube", "reply")).toBe(10_000);
    expect(threadActions(["reply", "comment", "hide", "delete"], "comment")).toEqual(["reply", "comment", "hide", "delete"]);
  });
});

describe("LinkedIn in the UI", () => {
  const li = (state: SocialAccount["state"], webhookExpiresAt: string | null = null) => ({ platform: "linkedin" as const, state, webhookExpiresAt });
  const days = (d: number) => new Date(NOW + d * 86_400_000).toISOString();

  it("shows until when the webhook subscription runs", () => {
    expect(webhookLabel(li({ subscriptionStatus: "active", grantExpiresAt: days(300) }, days(300)), NOW)).toEqual({ text: `Webhook subscription until ${new Date(days(300)).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" })}.`, warn: false });
  });

  it("warns when it ends soon, has ended, or failed, and asks for the yearly reconnect in time", () => {
    expect(webhookLabel(li({ subscriptionStatus: "expiring", grantExpiresAt: days(5) }, days(5)), NOW)).toMatchObject({ warn: true, text: expect.stringMatching(/Reconnect before .*every year/) });
    expect(webhookLabel(li({ subscriptionStatus: "active" }, days(-1)), NOW)).toMatchObject({ warn: true, text: expect.stringMatching(/ended.*Reconnect/) });
    expect(webhookLabel(li({ subscriptionStatus: "error", subscriptionError: "Not enough permissions" }), NOW)).toMatchObject({ warn: true, text: expect.stringMatching(/failed: Not enough permissions/) });
  });

  it("says when the server has no webhook (polling only), and shows nothing for other platforms or before the first check", () => {
    expect(webhookLabel(li({ subscriptionStatus: "not_configured" }), NOW)).toMatchObject({ warn: false, text: expect.stringMatching(/every 30 minutes/) });
    expect(webhookLabel(li({}), NOW)).toBeNull();
    expect(webhookLabel({ platform: "youtube", state: {}, webhookExpiresAt: days(3) }, NOW)).toBeNull();
  });

  it("caps comments at 1,250 characters, and deletes only the Page's own comments", () => {
    expect(textLimit("linkedin", "reply")).toBe(1250);
    expect(threadActions(["reply", "comment", "delete"], "comment")).toEqual(["reply", "comment", "delete"]);
    expect(canDeleteMessage("linkedin", "outbound")).toBe(true);
    expect(canDeleteMessage("linkedin", "inbound")).toBe(false);
    expect(canDeleteMessage("facebook", "inbound")).toBe(true);
  });
});

describe("TikTok in the UI", () => {
  const tt = (state: SocialAccount["state"]) => ({ platform: "tiktok" as const, state, webhookExpiresAt: null });
  const days = (d: number) => new Date(NOW + d * 86_400_000).toISOString();

  it("says whether comments come by webhook or by the 15-minute check, and when the webhook fails", () => {
    expect(webhookLabel(tt({ subscriptionStatus: "active", grantExpiresAt: days(300) }), NOW)).toEqual({ text: "New comments arrive by webhook within about 5 minutes.", warn: false });
    expect(webhookLabel(tt({ subscriptionStatus: "not_configured" }), NOW)).toMatchObject({ warn: false, text: expect.stringMatching(/every 15 minutes/) });
    expect(webhookLabel(tt({ subscriptionStatus: "error", subscriptionError: "Permission denied" }), NOW)).toMatchObject({ warn: true, text: expect.stringMatching(/failed: Permission denied/) });
    expect(webhookLabel(tt({}), NOW)).toBeNull();
  });

  it("asks for the yearly reconnect in time, and says when the sign-in has ended", () => {
    expect(webhookLabel(tt({ subscriptionStatus: "active", grantExpiresAt: days(5) }), NOW)).toMatchObject({ warn: true, text: expect.stringMatching(/Reconnect before .*TikTok asks every year/) });
    expect(webhookLabel(tt({ subscriptionStatus: "active", grantExpiresAt: days(-1) }), NOW)).toMatchObject({ warn: true, text: expect.stringMatching(/sign-in ended.*Reconnect/) });
  });

  it("caps replies at 1,200 characters, deletes only the account's own comments, and has no DMs", () => {
    expect(textLimit("tiktok", "reply")).toBe(1200);
    expect(canDeleteMessage("tiktok", "outbound")).toBe(true);
    expect(canDeleteMessage("tiktok", "inbound")).toBe(false);
    expect(deletesOwnOnly("tiktok")).toBe(true);
    expect(deletesOwnOnly("facebook")).toBe(false);
    expect(threadActions(["reply", "comment", "hide", "delete", "like"], "comment")).toEqual(["reply", "comment", "hide", "delete", "like"]);
  });
});
