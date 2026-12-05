import { SocialRuleError } from "./platform";

/**
 * Messenger's reply rules, enforced on the server (the web app's
 * lib/social.ts messagingWindow shows the same thing to the person):
 *
 * - Within 24 h of the person's last message: a standard reply
 *   (messaging_type RESPONSE).
 * - From 24 h to 7 days: only a human agent's reply, sent with
 *   messaging_type MESSAGE_TAG and tag HUMAN_AGENT. Meta grants the Human
 *   Agent feature through App Review, even for our own Page; until then
 *   Meta refuses these sends (error 10 / 2018278 → blocked, never retried).
 * - After 7 days, or if they never wrote: nothing can go. Missive refuses
 *   rather than queue a send that would only bounce.
 * - A private reply to a comment: one message, within 7 days of the comment.
 *
 * Source: developers.facebook.com/docs/messenger-platform/policy/policy-overview
 * and /docs/features-reference/human-agent (Phase 0 research, 2026-12-05).
 */

const HOUR = 3_600_000;
export const STANDARD_WINDOW_MS = 24 * HOUR;
export const HUMAN_AGENT_WINDOW_MS = 7 * 24 * HOUR;
export const PRIVATE_REPLY_WINDOW_MS = 7 * 24 * HOUR;

export type MessengerWindow =
  | { state: "open"; endsAt: number }
  | { state: "human_agent"; endsAt: number }
  | { state: "closed"; reason: string };

/** Where a DM thread stands, from when the person last wrote. */
export function messengerWindow(lastInboundAt: string | null | undefined, now = Date.now()): MessengerWindow {
  const last = lastInboundAt ? Date.parse(lastInboundAt) : NaN;
  if (!Number.isFinite(last)) return { state: "closed", reason: "They haven't written to the Page yet; Messenger only allows a reply once they do." };
  if (now < last + STANDARD_WINDOW_MS) return { state: "open", endsAt: last + STANDARD_WINDOW_MS };
  if (now < last + HUMAN_AGENT_WINDOW_MS) return { state: "human_agent", endsAt: last + HUMAN_AGENT_WINDOW_MS };
  return { state: "closed", reason: "The 7-day reply window is closed; they need to message the Page first." };
}

/** How a DM goes out now: the Send API's messaging_type (and tag), or a SocialRuleError when it can't. */
export function sendTypeFor(lastInboundAt: string | null | undefined, now = Date.now()): { messaging_type: "RESPONSE" } | { messaging_type: "MESSAGE_TAG"; tag: "HUMAN_AGENT" } {
  const w = messengerWindow(lastInboundAt, now);
  if (w.state === "open") return { messaging_type: "RESPONSE" };
  if (w.state === "human_agent") return { messaging_type: "MESSAGE_TAG", tag: "HUMAN_AGENT" };
  throw new SocialRuleError(w.reason);
}

/**
 * Checked before a DM is queued: the window must be open, and past 24 h the
 * sender must have chosen a human agent reply (the composer sends
 * tag HUMAN_AGENT), since Meta only allows the tag for a person's own words.
 * Returns the tag to store with it.
 */
export function checkDmWindow(lastInboundAt: string | null | undefined, tag: "HUMAN_AGENT" | undefined, now = Date.now()): "HUMAN_AGENT" | undefined {
  const w = messengerWindow(lastInboundAt, now);
  if (w.state === "closed") throw new SocialRuleError(w.reason);
  if (w.state === "human_agent") {
    if (tag !== "HUMAN_AGENT") throw new SocialRuleError("It's past 24 hours since they last wrote: only a human agent reply (tag HUMAN_AGENT) can go now.");
    return "HUMAN_AGENT";
  }
  return undefined;
}

/**
 * Checked before a private reply is queued: one per comment, within 7 days
 * of it. Returns the time after which it must not go (checked again at send).
 */
export function checkPrivateReply(commentAt: string | null | undefined, alreadySent: boolean, now = Date.now()): string {
  if (alreadySent) throw new SocialRuleError("A private reply to this comment was already sent; Messenger allows one per comment.");
  const at = commentAt ? Date.parse(commentAt) : NaN;
  if (!Number.isFinite(at)) throw new SocialRuleError("That comment can't get a private reply.");
  const until = at + PRIVATE_REPLY_WINDOW_MS;
  if (now >= until) throw new SocialRuleError("Private replies are only allowed within 7 days of the comment.");
  return new Date(until).toISOString();
}
