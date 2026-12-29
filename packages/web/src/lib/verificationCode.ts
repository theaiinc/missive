/**
 * Finds the one-time code in a sign-in or verification email ("Your code is
 * 482 913", "G-123456 is your Google verification code"), so Missive can
 * offer it to copy with one click.
 *
 * It only answers when the message talks about a code: a number in an
 * ordinary email (an order, a price, a date, a phone number) is left alone.
 * A miss costs a copy by hand; a wrong code costs a failed sign-in, so it
 * errs toward finding nothing.
 */

/** Words that say a code is near. Lowercase; matched as words. */
const KEYWORDS = [
  "verification code",
  "verify",
  "verification",
  "confirmation code",
  "security code",
  "login code",
  "log in code",
  "log-in code",
  "sign in code",
  "sign-in code",
  "signin code",
  "access code",
  "authentication code",
  "auth code",
  "one-time code",
  "one time code",
  "one-time password",
  "one time password",
  "one-time passcode",
  "passcode",
  "otp",
  "2fa",
  "two-factor",
  "two factor",
  "pin",
  "code",
  // A few other languages people get these in.
  "código",
  "codigo",
  "code de vérification",
  "bestätigungscode",
  "sicherheitscode",
  "mã xác minh",
  "mã xác thực",
  "mã otp",
  "验证码",
  "認証コード",
  "인증번호",
];

// Latin words match as whole words ("code", not "barcode" or "codes");
// Chinese, Japanese and Korean ones anywhere.
const KEYWORD_RE = new RegExp(
  KEYWORDS.map((k) => {
    const e = k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return /^[\p{Script=Latin}\p{N}\s'-]+$/u.test(k) ? `(?<![\\p{L}\\p{N}])${e}(?![\\p{L}])` : e;
  }).join("|"),
  "giu",
);

/** Weak words ("code", "pin") count only in a message about signing in or confirming something. */
const WEAK = new Set(["code", "pin", "verify", "código", "codigo"]);
const ABOUT_SIGN_IN =
  /(?<![\p{L}])(sign(?:ing)?[ -]?in|log(?:ging)?[ -]?in|login|verif|confirm|authenticat|two-step|2-step|security|password|expire|one-time|account)/iu;

/**
 * A code: 4 to 8 digits, maybe split in two by a space or a hyphen
 * ("482 913", "482-913"), maybe after a short prefix ("G-123456"); or 5 to
 * 10 capitals and digits with at least one of each ("7KQ2ZX").
 */
const CANDIDATE_RE =
  /(?<![\p{L}\p{N}_\-./:@#$€£¥+])(?<!\d[ -])(?:([A-Z]{1,3}-)?(\d{3,4}[ -]\d{3,4}|\d{4,8})|((?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{5,10}))(?![\p{L}\p{N}_]|[.,:/]\d|[ -]\d|%)/gu;

export interface VerificationCode {
  /** What to paste: separators removed ("482913", "G-123456"). */
  code: string;
  /** As the email wrote it, for showing. */
  shown: string;
}

/**
 * The verification code in a message, or null. Give the subject and the
 * plain-text body; quoted replies ("> ...") are skipped.
 */
export function findVerificationCode(subject: string | undefined, body: string | undefined): VerificationCode | null {
  const text = `${subject ?? ""}\n${stripQuoted(body ?? "")}`.slice(0, 20_000);
  const signIn = ABOUT_SIGN_IN.test(text);

  let best: { found: VerificationCode; score: number } | null = null;
  for (const k of text.matchAll(KEYWORD_RE)) {
    const at = k.index!;
    const end = at + k[0].length;
    // "code" alone needs care: "zip code 94110", "promo code SAVE20".
    const word = k[0].toLowerCase();
    const before = text.slice(Math.max(0, at - 12), at).toLowerCase();
    if (word === "code" && /\b(zip|postal|post|area|promo|promotion|discount|coupon|country|dress|source|status|error|tracking)\s*$/.test(before)) continue;
    if (word === "pin" && /\b(drop|map)\s*$/.test(before)) continue;
    const weak = WEAK.has(word);
    if (weak && !signIn) continue;

    // The code usually follows ("Your code: 482913"), within the sentence or
    // the next line; sometimes it comes first ("482913 is your code").
    const after = text.slice(end, end + 140);
    const ahead = candidates(after).map((c) => ({ ...c, distance: c.index }));
    const behindText = text.slice(Math.max(0, at - 40), at);
    const behind = candidates(behindText)
      // Only the code right before the keyword, in the same line.
      .filter((c) => !/\n/.test(behindText.slice(c.index)))
      .map((c) => ({ ...c, distance: behindText.length - c.index - c.found.shown.length + 10 }));

    for (const c of [...ahead, ...behind]) {
      // Specific words ("verification code") count for more than "code" or "pin".
      const strength = weak ? 0 : 40;
      const score = strength - c.distance + (/^\d+$/.test(c.found.code) ? 10 : 0);
      if (!best || score > best.score) best = { found: c.found, score };
    }
  }
  return best?.found ?? null;
}

function candidates(text: string): { index: number; found: VerificationCode }[] {
  const out: { index: number; found: VerificationCode }[] = [];
  for (const m of text.matchAll(CANDIDATE_RE)) {
    const shown = m[0];
    const index = m.index!;
    const lead = text.slice(Math.max(0, index - 24), index).toLowerCase();
    // Money, order and phone numbers, and years beside a date.
    if (/(\$|€|£|¥|usd|eur|vnd)\s*$/.test(lead)) continue;
    if (/(order|invoice|ticket|case|ref|reference|account|acct|no\.|number|phone|tel|call|ext\.?)\s*[:#]?\s*$/.test(lead)) continue;
    if (/^(19|20)\d\d$/.test(shown) && /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|©|copyright)[a-z]*\.?\s*\d{0,2},?\s*$/i.test(lead)) continue;
    if (/^(19|20)\d\d$/.test(shown) && /©|\(c\)|copyright/i.test(text.slice(Math.max(0, index - 30), index + 30))) continue;
    // Words of capitals without a digit can't match; a capital word with digits
    // that is a sentence's own word ("COVID19") is rare enough to allow.
    const code = m[1] ? `${m[1]}${m[2]!.replace(/[ -]/g, "")}` : (m[2] ?? m[3]!).replace(/[ -]/g, "");
    out.push({ index, found: { code, shown } });
  }
  return out;
}

/** The message without the quoted message it replies to. */
function stripQuoted(body: string): string {
  const lines = body.split("\n");
  const kept: string[] = [];
  for (const line of lines) {
    if (/^\s*>/.test(line)) continue;
    // "On Mon, Jan 1, 2026, Ann wrote:" starts the quote in plain text.
    if (/^On .{4,120} wrote:\s*$/.test(line.trim())) break;
    kept.push(line);
  }
  return kept.join("\n");
}
