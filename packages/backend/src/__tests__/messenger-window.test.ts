import { describe, expect, it } from "vitest";
import { checkDmWindow, checkPrivateReply, messengerWindow, sendTypeFor } from "../social/messenger-window";
import { SocialRuleError } from "../social/platform";

const NOW = Date.parse("2026-12-05T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

describe("Messenger reply window", () => {
  it("is a standard reply within 24 h of the person's last message", () => {
    expect(messengerWindow(hoursAgo(23.9), NOW).state).toBe("open");
    expect(sendTypeFor(hoursAgo(1), NOW)).toEqual({ messaging_type: "RESPONSE" });
    expect(checkDmWindow(hoursAgo(1), undefined, NOW)).toBeUndefined();
    // A tag the composer sent anyway doesn't turn a standard reply into a tagged one.
    expect(checkDmWindow(hoursAgo(1), "HUMAN_AGENT", NOW)).toBeUndefined();
  });

  it("needs HUMAN_AGENT from 24 h to 7 days", () => {
    expect(messengerWindow(hoursAgo(24), NOW).state).toBe("human_agent");
    expect(sendTypeFor(hoursAgo(24 * 6.9), NOW)).toEqual({ messaging_type: "MESSAGE_TAG", tag: "HUMAN_AGENT" });
    expect(checkDmWindow(hoursAgo(30), "HUMAN_AGENT", NOW)).toBe("HUMAN_AGENT");
    expect(() => checkDmWindow(hoursAgo(30), undefined, NOW)).toThrow(/human agent/);
  });

  it("refuses after 7 days, or before they ever wrote", () => {
    for (const last of [hoursAgo(24 * 7), hoursAgo(24 * 30), null]) {
      expect(messengerWindow(last, NOW).state).toBe("closed");
      expect(() => sendTypeFor(last, NOW)).toThrow(SocialRuleError);
      expect(() => checkDmWindow(last, "HUMAN_AGENT", NOW)).toThrow(SocialRuleError);
    }
    expect(() => checkDmWindow(hoursAgo(24 * 8), "HUMAN_AGENT", NOW)).toThrow(/7-day reply window is closed/);
  });
});

describe("Private replies", () => {
  it("allows one within 7 days of the comment, and says until when", () => {
    expect(checkPrivateReply(hoursAgo(24 * 6), false, NOW)).toBe(new Date(NOW + 24 * 3_600_000).toISOString());
  });

  it("refuses a second one, or one after 7 days", () => {
    expect(() => checkPrivateReply(hoursAgo(1), true, NOW)).toThrow(/already sent/);
    expect(() => checkPrivateReply(hoursAgo(24 * 7), false, NOW)).toThrow(/within 7 days/);
    expect(() => checkPrivateReply(null, false, NOW)).toThrow(SocialRuleError);
  });

  it("refuses as an HTTP 422 with the reason", () => {
    const err = (() => {
      try {
        checkPrivateReply(hoursAgo(1), true, NOW);
      } catch (e) {
        return e as SocialRuleError;
      }
    })()!;
    expect(err.getStatus()).toBe(422);
    expect(err.message).toMatch(/one per comment/);
  });
});
