import { describe, expect, it } from "vitest";
import { chatEnter, isLinkShortcut } from "../keys";

describe("Ask Missive AI: Enter and Shift+Enter", () => {
  it("sends on Enter and starts a new line on Shift+Enter or Alt+Enter", () => {
    expect(chatEnter({ key: "Enter" })).toBe("send");
    expect(chatEnter({ key: "Enter", shiftKey: true })).toBe("newline");
    expect(chatEnter({ key: "Enter", altKey: true })).toBe("newline");
    expect(chatEnter({ key: "a" })).toBeNull();
  });

  it("doesn't send while an input method (Vietnamese, Chinese…) is finishing a word", () => {
    expect(chatEnter({ key: "Enter", isComposing: true })).toBeNull();
    expect(chatEnter({ key: "Enter", nativeEvent: { isComposing: true } })).toBeNull();
  });
});

describe("Ctrl+K / ⌘K inserts a link", () => {
  it("is Ctrl+K or ⌘K, upper or lower case", () => {
    expect(isLinkShortcut({ key: "k", ctrlKey: true })).toBe(true);
    expect(isLinkShortcut({ key: "k", metaKey: true })).toBe(true);
    expect(isLinkShortcut({ key: "K", ctrlKey: true })).toBe(true);
  });

  it("isn't plain K, Ctrl+Shift+K, or K while composing", () => {
    expect(isLinkShortcut({ key: "k" })).toBe(false);
    expect(isLinkShortcut({ key: "k", ctrlKey: true, shiftKey: true })).toBe(false);
    expect(isLinkShortcut({ key: "j", ctrlKey: true })).toBe(false);
    expect(isLinkShortcut({ key: "k", ctrlKey: true, isComposing: true })).toBe(false);
  });
});
