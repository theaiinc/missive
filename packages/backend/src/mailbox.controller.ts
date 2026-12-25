import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, HttpCode, NotFoundException, Post, Query, Req, UnauthorizedException } from "@nestjs/common";
import type { Request } from "express";
import { timingSafeEqual } from "node:crypto";
import { MailboxService, SendError } from "./mailbox.service";
import { messageBody } from "./message-html";
import { GmailSendError, GmailSendService } from "./gmail-send.service";
import type { IncomingAttachment } from "./storage/storage.service";
import { UsersService } from "./users.service";
import { GroupsService } from "./groups.service";
import { currentUser, requireUser, runAsUser } from "./request-context";
import { localPartProblem, normalizeLocalPart } from "./mailbox-claim";
import { IMAGE_BUILD_ID, SETTINGS_BUILD_ID } from "./build-id";

const validEmail = (s: unknown): s is string => typeof s === "string" && /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(s);
const list = (value: unknown): string[] =>
  (Array.isArray(value) ? value : typeof value === "string" ? value.split(/[,;\s]+/) : []).map((s) => String(s).trim()).filter(Boolean);

function bearerMatches(header: string | undefined, secret: string | undefined): boolean {
  if (!secret || secret.length < 32 || !header?.startsWith("Bearer ")) return false;
  const given = Buffer.from(header.slice(7));
  const expected = Buffer.from(secret);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

@Controller("api/v1")
export class MailboxController {
  constructor(
    private readonly mail: MailboxService,
    private readonly users: UsersService,
    private readonly groups: GroupsService,
    private readonly gmail: GmailSendService
  ) {}

  @Get("health")
  health() {
    // build: which deploy's image this is; settingsBuild: which deploy's settings it was started with
    // (build-id.ts). The edge Worker restarts the container until both are the latest.
    return { ok: true, build: IMAGE_BUILD_ID ?? SETTINGS_BUILD_ID, settingsBuild: SETTINGS_BUILD_ID };
  }

  /**
   * Mail for a hosted mailbox, posted by the edge Worker (Cloudflare Email
   * Routing) with INBOUND_SECRET. The body is the raw message (message/rfc822);
   * x-envelope-to names the mailbox. 404 tells the Worker to reject the mail (or forward it: FORWARD_UNKNOWN).
   */
  @Post("inbound")
  @HttpCode(200)
  async inbound(@Req() req: Request) {
    if (!bearerMatches(req.headers.authorization, process.env.INBOUND_SECRET)) throw new UnauthorizedException();
    const to = String(req.headers["x-envelope-to"] ?? "").toLowerCase();
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) throw new BadRequestException("Send the raw message as message/rfc822");
    const from = String(req.headers["x-envelope-from"] ?? "");
    const mailbox = to ? await this.users.mailbox(to) : null;
    if (!mailbox) {
      // A group: every member gets it in their own inbox, filed under the group's address.
      const group = to ? await this.groups.byAddress(to) : null;
      const members = group ? await this.groups.recipients(group.id) : [];
      if (!group || !members.length) throw new NotFoundException("No such mailbox");
      let stored = 0;
      for (const member of members) {
        const copy = { address: group.address, domain: group.domain, userId: member.id, displayName: group.name };
        if (await runAsUser(member, () => this.mail.receive(req.body as Buffer, copy, from))) stored++;
      }
      return { stored: stored > 0, members: members.length };
    }
    const owner = await this.users.byId(mailbox.userId);
    if (!owner) throw new NotFoundException("No such mailbox");
    const stored = await runAsUser(owner, () =>
      this.mail.receive(req.body as Buffer, mailbox, from)
    );
    return { stored };
  }

  /** Sends from one of the signed-in user's mailboxes. */
  /**
   * Is <localPart>@<offered domain> free? Only for someone with a mailbox offer
   * (see UsersService.mailboxOffer); the domain always comes from the offer.
   */
  @Get("mailboxes/available")
  async available(@Query("localPart") raw: unknown) {
    const user = requireUser();
    const domain = await this.users.mailboxOffer(user.id);
    if (!domain) throw new ForbiddenException("No mailbox to claim");
    const localPart = normalizeLocalPart(raw);
    const problem = localPartProblem(localPart);
    const address = `${localPart}@${domain}`;
    if (problem) return { address, available: false, reason: problem };
    const taken = await this.users.addressTaken(address);
    return { address, available: !taken, ...(taken && { reason: "taken" }) };
  }

  /** Claims <localPart>@<offered domain> as the signed-in person's hosted mailbox. */
  @Post("mailboxes")
  async claim(@Body() body: { localPart?: unknown }) {
    const user = requireUser();
    const domain = await this.users.mailboxOffer(user.id);
    if (!domain) throw new ForbiddenException("No mailbox to claim");
    const localPart = normalizeLocalPart(body?.localPart);
    const problem = localPartProblem(localPart);
    if (problem) throw new BadRequestException(problem === "reserved" ? "That address is reserved" : "Use letters, numbers and . _ - only");
    const mailbox = await this.users.createMailbox(user.id, `${localPart}@${domain}`, domain, user.name);
    if (!mailbox) throw new ConflictException("That address was just taken");
    return { mailbox };
  }

  @Post("send")
  async send(@Body() body: Record<string, unknown>) {
    const to = list(body.to);
    const cc = list(body.cc);
    const bcc = list(body.bcc);
    const subject = typeof body.subject === "string" ? body.subject.trim() : "";
    // Formatted in Compose: `html`, sanitized here, and the plain text made from it. Otherwise `text`.
    const { text, html } = messageBody({
      text: typeof body.text === "string" ? body.text : "",
      html: typeof body.html === "string" ? body.html : undefined,
    });
    const problems: string[] = [];
    if (!validEmail(body.from)) problems.push("Choose a From address.");
    if (!to.length) problems.push("Add at least one recipient.");
    const bad = [...to, ...cc, ...bcc].filter((a) => !validEmail(a));
    if (bad.length) problems.push(`Check these addresses: ${bad.join(", ")}.`);
    if (to.length + cc.length + bcc.length > 50) problems.push("Send to 50 people or fewer at a time.");
    if (!subject) problems.push("Add a subject.");
    if (!text.trim()) problems.push("Write a message.");
    const attachments = parseAttachments(body.attachments, problems);
    // A connected app's token (Scents): one new email to one person, nothing hidden in it.
    if (currentUser()?.tokenScope === "send" && (to.length + cc.length + bcc.length > 1 || attachments.length || body.replyTo !== undefined || body.readReceipt === true)) {
      throw new ForbiddenException("This token can only send a new email to one person, without files");
    }
    if (problems.length) throw new BadRequestException(problems.join(" "));
    // From a connected Gmail account: through Gmail, in the original's Gmail thread.
    if (await this.gmail.account(body.from as string)) {
      try {
        const missive = await this.gmail.send({
          from: body.from as string,
          to,
          cc,
          bcc,
          subject,
          text,
          html,
          replyTo: typeof body.replyTo === "string" ? body.replyTo : undefined,
          readReceipt: body.readReceipt === true,
          attachments,
        });
        return { id: missive.id, threadId: missive.threadId };
      } catch (error) {
        if (error instanceof GmailSendError) throw new BadRequestException(error.message);
        throw error;
      }
    }
    try {
      const missive = await this.mail.send({
        from: body.from as string,
        to,
        cc,
        bcc,
        subject,
        text,
        html,
        replyTo: typeof body.replyTo === "string" ? body.replyTo : undefined,
        readReceipt: body.readReceipt === true,
        attachments,
      });
      return { id: missive.id, threadId: missive.threadId };
    } catch (error) {
      if (error instanceof SendError) throw new BadRequestException(error.message);
      throw error;
    }
  }
}

/** Room left for the message itself under Gmail's and Cloudflare's 25 MB per message. */
const MAX_SEND_BYTES = 24 * 1024 * 1024;

/** Compose's files ({ filename, mimeType, content: base64 }); problems the person can fix go into `problems`. */
function parseAttachments(value: unknown, problems: string[]): IncomingAttachment[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 20) {
    problems.push("Attach 20 files or fewer.");
    return [];
  }
  const files = value.map((v) => {
    const f = (v ?? {}) as Record<string, unknown>;
    return {
      filename: typeof f.filename === "string" && f.filename.trim() ? f.filename.trim().slice(0, 200) : "attachment",
      mimeType: typeof f.mimeType === "string" && /^[\w.+-]+\/[\w.+-]+$/.test(f.mimeType) ? f.mimeType : "application/octet-stream",
      content: Buffer.from(typeof f.content === "string" ? f.content : "", "base64"),
    };
  });
  if (files.some((f) => !f.content.length)) problems.push("An attachment couldn't be read; attach it again.");
  if (files.reduce((n, f) => n + f.content.length, 0) > MAX_SEND_BYTES) problems.push("Attachments can be 24 MB in all.");
  return files;
}
