import type { Missive } from "@theaiinc/missive-core";

/** The social inbox's API shapes (backend social/social.service.ts) and the rules the UI shows. */

export type SocialPlatform = "facebook" | "messenger" | "instagram" | "youtube" | "linkedin" | "tiktok";
export type SocialActionKind = "reply" | "comment" | "private_reply" | "dm" | "hide" | "delete" | "like";
export type GroupRole = "owner" | "moderator" | "member";

export const PLATFORM_NAMES: Record<SocialPlatform, string> = {
  facebook: "Facebook",
  messenger: "Messenger",
  instagram: "Instagram",
  youtube: "YouTube",
  linkedin: "LinkedIn",
  tiktok: "TikTok",
};

export const PLATFORM_STYLE: Record<SocialPlatform, string> = {
  facebook: "bg-blue-100 text-blue-700 dark:bg-blue-950 dark:text-blue-300",
  messenger: "bg-violet-100 text-violet-700 dark:bg-violet-950 dark:text-violet-300",
  instagram: "bg-pink-100 text-pink-700 dark:bg-pink-950 dark:text-pink-300",
  youtube: "bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300",
  linkedin: "bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-300",
  tiktok: "bg-zinc-200 text-zinc-800 dark:bg-zinc-800 dark:text-zinc-200",
};

export type TeamInbox = { id: string; name: string; groupId: string; groupName: string; role: GroupRole };
export type TeamMember = { id: string; email: string; name: string | null; role: GroupRole };

export type SocialAccount = {
  id: string;
  platform: SocialPlatform;
  name: string;
  externalId: string;
  status: "active" | "needs_reauth" | "disabled";
  lastError: string | null;
  subscribedAt: string | null;
  webhookExpiresAt: string | null;
  backfilledAt: string | null;
  cursorAt: string | null;
  state: { quotaDay?: string; quotaUsed?: number; quotaLimit?: number };
};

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
  accounts: {
    id: string;
    platform: SocialPlatform;
    name: string;
    status: string;
    posts: { postId: string | null; postUrl: string | null; postExcerpt: string | null; threads: SocialThreadSummary[] }[];
  }[];
};

export type OutboxItem = {
  id: string;
  kind: SocialActionKind;
  payload: { targetId: string; text?: string; hidden?: boolean; tag?: string };
  state: "pending" | "sent" | "failed" | "blocked";
  lastError: string | null;
  attempts: number;
  nextAttemptAt: string;
  createdBy: string | null;
};

export type SocialMessage = Missive & { sentBy?: string | null; hidden?: boolean; liked?: boolean };

export type SocialThreadDetail = {
  thread: {
    id: string;
    accountId: string;
    platform: SocialPlatform;
    kind: "comment" | "dm";
    postId: string | null;
    postUrl: string | null;
    postExcerpt: string | null;
    authorName: string | null;
    lastInboundAt: string | null;
    privateReplyAt: string | null;
    /** Messenger: when the person last read the conversation. */
    peerReadAt?: string | null;
    status: "open" | "done";
  };
  account: { id: string; platform: SocialPlatform; name: string; status: string; externalId: string } | null;
  actions: SocialActionKind[];
  role: GroupRole;
  messages: SocialMessage[];
  notes: { id: string; authorId: string | null; body: string; at: string }[];
  assignment: { assigneeId: string | null; assignedBy: string | null; at: string } | null;
  outbox: OutboxItem[];
};

const HOUR = 3_600_000;
/** Messenger and Instagram: a standard reply within 24 h of the person's last message. */
export const STANDARD_WINDOW_MS = 24 * HOUR;
/** With the HUMAN_AGENT tag (once Meta approves it), a person may answer for 7 days. */
export const HUMAN_AGENT_WINDOW_MS = 7 * 24 * HOUR;
/** A private reply to a comment: one message within 7 days of the comment. */
export const PRIVATE_REPLY_WINDOW_MS = 7 * 24 * HOUR;

export type MessagingWindow =
  | { state: "open"; endsAt: number; remainingMs: number }
  /** Past 24 h: only a human agent's tagged reply (needs Meta's approval). */
  | { state: "human_agent"; endsAt: number; remainingMs: number }
  | { state: "closed" }
  /** Comments have no window. */
  | { state: "none" };

/** Where a DM thread stands for replying, from the person's last message. */
export function messagingWindow(kind: "comment" | "dm", lastInboundAt: string | null, now = Date.now()): MessagingWindow {
  if (kind !== "dm") return { state: "none" };
  if (!lastInboundAt) return { state: "closed" };
  const last = Date.parse(lastInboundAt);
  if (now < last + STANDARD_WINDOW_MS) return { state: "open", endsAt: last + STANDARD_WINDOW_MS, remainingMs: last + STANDARD_WINDOW_MS - now };
  if (now < last + HUMAN_AGENT_WINDOW_MS) return { state: "human_agent", endsAt: last + HUMAN_AGENT_WINDOW_MS, remainingMs: last + HUMAN_AGENT_WINDOW_MS - now };
  return { state: "closed" };
}

/** "5h 12m", "2d 3h", "4m". */
export function formatRemaining(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** What the window timer says. */
export function windowLabel(w: MessagingWindow): string | null {
  switch (w.state) {
    case "open":
      return `${formatRemaining(w.remainingMs)} left to reply`;
    case "human_agent":
      return `Past 24 h: human agent reply only, ${formatRemaining(w.remainingMs)} left`;
    case "closed":
      return "Reply window closed";
    default:
      return null;
  }
}

/** Whether a private reply may still go to a comment thread (one, within 7 days of the comment). */
export function canPrivateReply(commentAt: string | null, privateReplyAt: string | null, now = Date.now()): boolean {
  if (!commentAt || privateReplyAt) return false;
  return now < Date.parse(commentAt) + PRIVATE_REPLY_WINDOW_MS;
}

/** The last message the account sent that the person has read (Messenger read receipts), for a "Seen" mark. */
export function lastSeenId(messages: Pick<Missive, "id" | "direction" | "receivedAt">[], peerReadAt: string | null | undefined): string | null {
  if (!peerReadAt) return null;
  const readAt = Date.parse(peerReadAt);
  let seen: string | null = null;
  for (const m of messages) if (m.direction === "outbound" && Date.parse(m.receivedAt) <= readAt) seen = m.id;
  return seen;
}

/** Short relative time for lists. */
export function when(iso: string, now = Date.now()): string {
  const date = new Date(iso);
  const minutes = Math.floor((now - date.getTime()) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h`;
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** A fresh idempotency key per compose, so a double click or a retried request sends once. */
export function newClientKey(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return `c-${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Total unread across the inbox (for the nav badge). */
export function unreadCount(inbox: SocialInbox | undefined): number {
  return inbox?.accounts.reduce((n, a) => n + a.posts.reduce((m, p) => m + p.threads.reduce((k, t) => k + t.unread, 0), 0), 0) ?? 0;
}
