/**
 * Bulk edits to saved drafts from the AI chat ("in all drafts, link 'Book a call HERE' to https://…").
 * They work on the draft's HTML text only, never inside tags, and never put a link inside another link.
 */

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export type DraftEdit = { find: string; link?: string; replace?: string };

/** A web or mailto address, or null. */
export function safeLink(url: string): string | null {
  const u = url.trim();
  if (/^mailto:[^\s<>"]+@[^\s<>"]+$/i.test(u)) return u;
  try {
    const parsed = new URL(/^https?:\/\//i.test(u) ? u : `https://${u}`);
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || !parsed.hostname.includes(".") || /[\s<>"]/.test(u)) return null;
    return /^https?:\/\//i.test(u) ? u : `https://${u}`;
  } catch {
    return null;
  }
}

/** The HTML with the edit made, and how many places changed. Matching ignores case and keeps the draft's own wording. */
export function editHtml(html: string, edit: DraftEdit): { html: string; count: number } {
  const needle = esc(edit.find.trim());
  if (!needle) return { html, count: 0 };
  const re = new RegExp(escRe(needle), "gi");
  let count = 0;
  const inText = (text: string) =>
    text.replace(re, (hit) => {
      count++;
      return edit.link !== undefined ? `<a href="${esc(edit.link)}">${hit}</a>` : esc(edit.replace ?? "");
    });
  const out = html.replace(/(<a\b[^>]*>)([\s\S]*?)(<\/a>)|(<[^>]*>)|([^<]+)/gi, (whole, open, inner, close, tag, text) => {
    if (open !== undefined) {
      // Already a link: linking it again would nest links; a replacement still changes its words.
      if (edit.link !== undefined) return whole;
      return open + inner.replace(/(<[^>]*>)|([^<]+)/g, (_: string, t: string, x: string) => t ?? inText(x)) + close;
    }
    return tag ?? inText(text);
  });
  return { html: out, count };
}

/** The same edit on a draft's plain-text copy, so it agrees with the HTML. */
export function editText(text: string, edit: DraftEdit): string {
  const re = new RegExp(escRe(edit.find.trim()), "gi");
  return text.replace(re, (hit) => (edit.link !== undefined ? `${hit} (${edit.link})` : edit.replace ?? ""));
}
