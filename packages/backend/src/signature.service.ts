import { BadRequestException, Body, Controller, Get, Injectable, Logger, Put, Query } from "@nestjs/common";
import { createHash } from "node:crypto";
import { google } from "googleapis";
import { PostgresService } from "./storage/postgres.service";
import { openRows, seal } from "./storage/content-crypto";
import { ConnectorStore } from "./connector.store";
import { htmlToText, sanitizeHtml } from "./message-html";
import { safeError } from "./log-safe";

const addressHash = (address: string) => createHash("sha256").update(address.trim().toLowerCase()).digest("hex");
const MAX_SIGNATURE = 2_000;
/** Room for the links and tags around 2,000 characters of text. */
const MAX_SIGNATURE_HTML = 20_000;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Plain text as the editor's HTML: paragraphs, line breaks kept (as the web app's textToHtml). */
export const signatureTextToHtml = (text: string) =>
  text.trim() ? text.split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, "<br>")}</p>`).join("") : "";

/**
 * Gmail (and most mail apps) write each signature line as a <div>, and an
 * empty line as <div><br></div>. Messages carry no divs, so each becomes a
 * line break, in one paragraph, instead of the lines running together.
 */
export function divLines(html: string): string {
  if (!/<div\b/i.test(html)) return html;
  const lines = html
    .replace(/<div\b[^>]*>\s*<br\s*\/?>\s*<\/div>/gi, "<div></div>")
    .replace(/<\/div>/gi, "<br>")
    .replace(/<div\b[^>]*>/gi, "")
    .replace(/(\s*<br\s*\/?>)+\s*$/i, "");
  return `<p>${lines}</p>`;
}

/**
 * A signature as it's kept and shown: HTML cut down to what a message can
 * carry (links stay, scripts and images go) and its plain-text form.
 */
export function cleanSignature(input: { text?: string; html?: string }): { text: string; html: string } {
  if (typeof input.html === "string" && input.html.trim()) {
    const html = sanitizeHtml(divLines(input.html.slice(0, MAX_SIGNATURE_HTML)));
    return { html, text: htmlToText(html).slice(0, MAX_SIGNATURE) };
  }
  const text = (input.text ?? "").replace(/\r\n/g, "\n").trim().slice(0, MAX_SIGNATURE);
  return { text, html: signatureTextToHtml(text) };
}

export interface Signature {
  address: string;
  /** The signature as plain text. */
  text: string;
  /** The same, with its links and formatting (cleaned HTML; "" without a signature). */
  html: string;
  /** Where it came from: what you saved in Missive, your Gmail settings, or nothing yet. */
  source: "missive" | "gmail" | "none";
}

/**
 * Signatures, one per address you send from. What you save in Settings wins;
 * otherwise a connected Gmail account's own signature is used (read with the
 * Gmail access it already has). Both keep their links: a signature's "Pick a
 * time HERE" goes out still linking to the calendar.
 */
@Injectable()
export class SignatureService {
  private readonly log = new Logger("Signatures");

  constructor(
    private readonly pg: PostgresService,
    private readonly store: ConnectorStore,
  ) {}

  async get(address: string): Promise<Signature> {
    const { rows } = await this.pg.query(`SELECT owner_id, text, html FROM signatures WHERE address_hash = $1`, [addressHash(address)]);
    if (rows.length) {
      const row = (await openRows("signatures", rows))[0]!;
      // Saved before signatures kept HTML: its text, in paragraphs.
      return { address, text: row.text, html: row.html ?? signatureTextToHtml(row.text), source: "missive" };
    }
    const gmail = await this.fromGmail(address);
    return gmail ? { address, ...gmail, source: "gmail" } : { address, text: "", html: "", source: "none" };
  }

  async save(address: string, input: { text?: string; html?: string }): Promise<Signature> {
    const clean = cleanSignature(input);
    await this.pg.query(
      `INSERT INTO signatures (address_hash, text, html) VALUES ($1, $2, $3)
       ON CONFLICT (owner_id, address_hash) DO UPDATE SET text = EXCLUDED.text, html = EXCLUDED.html, updated_at = NOW()`,
      [addressHash(address), await seal("signatures", "text", clean.text), await seal("signatures", "html", clean.html)],
    );
    return { address, ...clean, source: "missive" };
  }

  /** The Gmail account's signature for this address, links kept; null without one. */
  private async fromGmail(address: string): Promise<{ text: string; html: string } | null> {
    const account = await this.store.getByEmail("gmail", address.toLowerCase());
    if (!account || account.status === "needs_reauth") return null;
    try {
      const oauth2 = this.store.createOAuth2Client();
      oauth2.setCredentials({ access_token: await this.store.getValidGmailToken(account.id) });
      const gmail = google.gmail({ version: "v1", auth: oauth2 as never });
      const res = await gmail.users.settings.sendAs.get({ userId: "me", sendAsEmail: account.email });
      const html = res.data.signature ?? "";
      if (!html.trim()) return null;
      const clean = cleanSignature({ html });
      return clean.text ? clean : null;
    } catch (e) {
      this.log.warn(`Couldn't read a Gmail signature: ${safeError(e)}`);
      return null;
    }
  }
}

@Controller("api/v1/signatures")
export class SignatureController {
  constructor(private readonly signatures: SignatureService) {}

  @Get()
  get(@Query("address") address?: string) {
    if (!address?.includes("@")) throw new BadRequestException("Which address?");
    return this.signatures.get(address);
  }

  @Put()
  save(@Body() body: { address?: string; text?: string; html?: string }) {
    if (!body?.address?.includes("@") || (typeof body.text !== "string" && typeof body.html !== "string")) {
      throw new BadRequestException("Send an address and the signature");
    }
    return this.signatures.save(body.address, { text: body.text, html: body.html });
  }
}
