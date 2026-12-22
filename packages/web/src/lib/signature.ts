/**
 * The signature and a reply's quote below what you write in Compose. The
 * signature is HTML so its links (a "Pick a time HERE") go out as links.
 */

/** Mail apps recognize "-- " on its own line as where a signature starts. */
export const SIGNATURE_DELIMITER = "-- ";

/**
 * A draft saved before signatures kept HTML has only its plain `tail`: the
 * signature (after "-- ") and then the quote. This is the signature's text.
 */
export function legacySignatureText(tail: string, quote: string): string {
  let sig = tail;
  if (quote && sig.endsWith(quote)) sig = sig.slice(0, -quote.length);
  return sig.trim().replace(/^--[ \t]*\n/, "").trim();
}

/** The signature and quote as plain text, for the message's text part and older apps. */
export function tailText(signatureText: string, quote: string): string {
  return [signatureText.trim() ? `${SIGNATURE_DELIMITER}\n${signatureText.trim()}` : "", quote].filter(Boolean).join("\n\n");
}

/** The signature as it goes out: the "-- " line, then the signature with its links. */
export function signatureBlockHtml(signatureHtml: string): string {
  return signatureHtml.replace(/<[^>]*>|&nbsp;|\s/g, "") ? `<p>${SIGNATURE_DELIMITER}</p>${signatureHtml}` : "";
}
