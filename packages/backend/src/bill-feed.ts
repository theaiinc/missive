/**
 * Bill feed to Bookkeeper: which emails are bills, and what can be read from
 * them. Bookkeeper keeps each one in "Bills to review" until someone records
 * it as a provider invoice or dismisses it (theaiinc/bookeeper,
 * docs/bills-to-review.md). The service that sends them is bill-feed.service.ts.
 *
 * Off unless all of these are set (backend env):
 *   BILL_FEED_ACCOUNTS               mailboxes whose bill-like mail is sent (comma separated)
 *   BILL_FEED_PROVIDER_ACCOUNTS      mailboxes that also get personal mail: only bill-like mail
 *                                    from a known provider (PROVIDER_DOMAINS) is sent from these
 * (at least one of the two lists)
 *   BOOKKEEPER_URL                   e.g. https://bookkeeper.theaiinc.com
 *   BOOKKEEPER_BILLS_CLIENT_ID       an Aegis client-credentials client Bookkeeper allows to send bills
 *   BOOKKEEPER_BILLS_CLIENT_SECRET
 *
 * Only what Bookkeeper needs leaves Missive: the mail's id, sender, subject,
 * date and, when they can be read without guessing, the provider, amount,
 * currency and invoice number. Never the body.
 */

type Env = Record<string, string | undefined>;

export interface BillFeedConfig {
  accounts: Set<string>;
  /** Mailboxes where only bill-like mail from a known provider counts. */
  providerAccounts: Set<string>;
  bookkeeperUrl: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** How far back mail is looked at (days). */
  sinceDays: number;
}

export function billFeedConfig(env: Env = process.env): BillFeedConfig | null {
  const list = (raw: string | undefined) =>
    new Set(
      (raw ?? "")
        .split(",")
        .map((a) => a.trim().toLowerCase())
        .filter(Boolean)
    );
  const accounts = list(env.BILL_FEED_ACCOUNTS);
  const providerAccounts = list(env.BILL_FEED_PROVIDER_ACCOUNTS);
  const url = env.BOOKKEEPER_URL?.trim().replace(/\/+$/, "");
  const clientId = env.BOOKKEEPER_BILLS_CLIENT_ID?.trim();
  const clientSecret = env.BOOKKEEPER_BILLS_CLIENT_SECRET;
  if ((!accounts.size && !providerAccounts.size) || !url?.startsWith("https://") || !clientId || !clientSecret) return null;
  const days = Number(env.BILL_FEED_SINCE_DAYS ?? 14);
  return {
    accounts,
    providerAccounts,
    bookkeeperUrl: url,
    issuer: (env.AEGIS_ISSUER ?? "https://id.theaiinc.com").replace(/\/+$/, ""),
    clientId,
    clientSecret,
    sinceDays: Number.isFinite(days) && days > 0 && days <= 60 ? days : 14,
  };
}

/** Words that make a subject a bill (English and Vietnamese, with and without accents). */
const BILL_WORDS =
  /\b(invoice|invoices|receipt|payment|payments|charge|charged|billing|bill|statement|amount due|past due|overdue)\b|hóa đơn|hoá đơn|hoa don|biên lai|bien lai|thanh toán|thanh toan|\bHĐĐT\b|\bHDDT\b/i;

/**
 * Mailboxes that only ever send bills: billing@…, invoice@…, payments-noreply@google.com,
 * and Vietnamese e-invoice senders (hoadon@…, hoadon_khanhlinh@…).
 */
const BILLING_LOCAL = /^(billing|bills|invoice|invoices|invoicing|receipts?|payments?|payments-noreply|accounts?-?payable|ar|hoadon(?:[._-][\w.-]*)?)(\+[^@]*)?@/i;

export function addressOf(sender: string | null | undefined): string {
  const text = (sender ?? "").trim();
  return (text.match(/<([^>]+)>/)?.[1] ?? text).trim().toLowerCase();
}

/** A repository notification ("[owner/repo] …", "Re: [owner/repo] …"): about code, never a bill. */
const REPO_NOTIFICATION = /^((re|fwd?):\s*)*\[[\w.-]+\/[\w.-]+\]/i;

/**
 * Our own alert mail about bills (Argus's "[Argus] Billing · … overdue"): sending
 * it back would make a new bill for every alert, which would alert again.
 */
const OWN_ALERT = /^((re|fwd?):\s*)*\[argus\]/i;

export function isBillLike(mail: { subject?: string | null; senderAddress?: string | null; classification?: string | null }): boolean {
  const subject = (mail.subject ?? "").trim();
  if (REPO_NOTIFICATION.test(subject) || OWN_ALERT.test(subject)) return false;
  if (mail.classification === "invoice") return true;
  if (BILL_WORDS.test(mail.subject ?? "")) return true;
  return BILLING_LOCAL.test(addressOf(mail.senderAddress));
}

/** Bookkeeper provider ids by sender domain (Bookkeeper checks them again). */
const PROVIDER_DOMAINS: Array<[string, string]> = [
  ["github.com", "github"],
  ["cloudflare.com", "cloudflare"],
  ["neon.tech", "neon"],
  ["neon.com", "neon"],
  ["anthropic.com", "anthropic"],
  ["byteplus.com", "byteplus"],
  ["wavespeed.ai", "wavespeed"],
  ["apple.com", "apple"],
  ["shopify.com", "shopify"],
  // The Tiktak virtual office (Lotus Hospitality), and the accountant
  // (Khánh Linh / W Group, e-invoices sent through Win Tech).
  ["lotushospitality.vn", "office"],
  ["win-tech.vn", "accounting"],
];

export function providerGuess(senderAddress: string, subject: string): string | undefined {
  const domain = addressOf(senderAddress).split("@")[1] ?? "";
  for (const [known, provider] of PROVIDER_DOMAINS) if (domain === known || domain.endsWith(`.${known}`)) return provider;
  if (domain === "google.com" || domain.endsWith(".google.com")) {
    if (/google cloud|cloud billing|gcp/i.test(subject)) return "google-cloud";
    if (/workspace|g suite/i.test(subject)) return "google-workspace";
    if (/google play|chrome web store/i.test(subject)) return "google-play";
  }
  return undefined;
}

const TOTAL_WORDS = /\b(total|amount due|amount paid|amount charged|balance due)\b|tổng cộng|tổng tiền|số tiền|thành tiền/i;
const USD = /(?:US\$|\$|USD\s?)\s?(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)(?!\d)/g;
const VND = /(\d{1,3}(?:[.,]\d{3})+|\d+)\s?(?:₫|đ\b|vnđ\b|vnd\b)/gi;

type Money = { currency: "USD" | "VND"; amount: string };

function amountsIn(text: string): Money[] {
  const found: Money[] = [];
  for (const m of text.matchAll(USD)) found.push({ currency: "USD", amount: m[1]!.replace(/,/g, "") });
  for (const m of text.matchAll(VND)) found.push({ currency: "VND", amount: m[1]!.replace(/[.,]/g, "") });
  return found;
}

const same = (a: Money[]) => a.length > 0 && a.every((x) => x.currency === a[0]!.currency && x.amount === a[0]!.amount);

/**
 * The amount the bill is for, when it can be told without guessing: the
 * amounts on lines that say total/amount due (all the same), else the only
 * amount in the text. Anything else is left out.
 */
export function billAmount(text: string): Money | undefined {
  const lines = text.split(/\r?\n|(?<=[.;])\s{2,}/);
  const totals = lines.filter((l) => TOTAL_WORDS.test(l)).flatMap(amountsIn);
  if (same(totals)) return totals[0];
  if (totals.length) return undefined;
  const all = amountsIn(text);
  return same(all) ? all[0] : undefined;
}

const REFERENCE =
  /(?:\b(?:invoice|receipt|order|bill)\b|hóa đơn|hoá đơn)\s*(?:number|no\.?|num(?:ber)?|id|#|số)?\s*[:#]?\s*#?([A-Z0-9][A-Z0-9._/-]{3,40})(?![A-Za-z0-9/])/gi;

/** The invoice or receipt number, when the text names one (it must hold a digit). Checked before #numbers. */
export function billReference(text: string): string | undefined {
  for (const m of text.matchAll(REFERENCE)) {
    // Numbers are upper case and digits: stop where a lower-case word runs on ("…089APayment").
    const ref = trimReference(m[1]!);
    if (/\d/.test(ref) && ref.length >= 4) return ref;
  }
  // "Your receipt from Anthropic #2785-3996-7944": a #number on its own.
  for (const m of text.matchAll(/#([A-Z0-9][A-Z0-9._/-]{3,40})/gi)) {
    const ref = trimReference(m[1]!);
    if (/\d/.test(ref)) return ref;
  }
  return undefined;
}

/** A reference up to where a capitalised word runs on into it, without trailing punctuation. */
function trimReference(raw: string): string {
  return raw.replace(/[A-Z][a-z].*$/, "").replace(/[.\-/]+$/, "");
}

/** Text of an HTML or plain body, enough to find a total and a number. */
export function plainText(body: string | null | undefined, max = 20_000): string {
  return (body ?? "")
    .slice(0, max * 4)
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#8363;/g, "₫")
    .replace(/[ \t]+/g, " ")
    .slice(0, max);
}

export interface BillCandidateBody {
  messageId: string;
  sender: string;
  subject: string;
  receivedAt: string;
  providerId?: string;
  amount?: string;
  currency?: "USD" | "VND";
  reference?: string;
}

export function billCandidate(mail: {
  id: string;
  subject?: string | null;
  senderName?: string | null;
  senderAddress?: string | null;
  receivedAt: string | Date;
  body?: string | null;
}): BillCandidateBody {
  const subject = (mail.subject ?? "").trim() || "(no subject)";
  const address = addressOf(mail.senderAddress);
  const text = `${subject}\n${plainText(mail.body)}`;
  const money = billAmount(text);
  const reference = billReference(text);
  const providerId = providerGuess(address, subject);
  return {
    messageId: `missive:${mail.id}`,
    sender: mail.senderName ? `${mail.senderName} <${address}>` : address,
    subject: subject.slice(0, 500),
    receivedAt: new Date(mail.receivedAt).toISOString(),
    ...(providerId ? { providerId } : {}),
    ...(money ? { amount: money.amount, currency: money.currency } : {}),
    ...(reference ? { reference } : {}),
  };
}

/**
 * Whether one email goes to Bookkeeper: bill-like mail of a BILL_FEED_ACCOUNTS
 * mailbox, or bill-like mail from a known provider in a BILL_FEED_PROVIDER_ACCOUNTS
 * mailbox (one that also gets personal receipts: rides, flights, shopping).
 */
export function shouldSend(
  config: Pick<BillFeedConfig, "accounts" | "providerAccounts">,
  mail: { accountEmail?: string | null; subject?: string | null; senderAddress?: string | null; classification?: string | null }
): boolean {
  const account = String(mail.accountEmail ?? "").trim().toLowerCase();
  const inAccounts = config.accounts.has(account);
  const inProviderAccounts = config.providerAccounts.has(account);
  if (!inAccounts && !inProviderAccounts) return false;
  if (!isBillLike(mail)) return false;
  return inAccounts || providerGuess(mail.senderAddress ?? "", mail.subject ?? "") !== undefined;
}

/**
 * Bumped when the rules above change: mail skipped under older rules is looked
 * at again (bill_feed.rules), so a mailbox or sender added later is caught
 * back to BILL_FEED_SINCE_DAYS.
 */
export const BILL_FEED_RULES = 2;
