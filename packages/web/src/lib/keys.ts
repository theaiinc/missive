/** The parts of a key press these helpers look at (a DOM or React keyboard event). */
export type KeyPress = { key: string; shiftKey?: boolean; altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; isComposing?: boolean; nativeEvent?: { isComposing?: boolean } };

const composing = (e: KeyPress) => !!(e.isComposing || e.nativeEvent?.isComposing);

/**
 * What Enter does in a chat box: it sends, Shift+Enter (or Alt+Enter) starts a
 * new line, and Enter that finishes a word in an input method (Vietnamese,
 * Chinese, Japanese keyboards) does neither.
 */
export function chatEnter(e: KeyPress): "send" | "newline" | null {
  if (e.key !== "Enter" || composing(e)) return null;
  return e.shiftKey || e.altKey ? "newline" : "send";
}

/** Ctrl+K (⌘K on a Mac) adds or edits a link, as in Gmail, Docs and Outlook. */
export function isLinkShortcut(e: KeyPress): boolean {
  return !!(e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k" && !composing(e);
}
