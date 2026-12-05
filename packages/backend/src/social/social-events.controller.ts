import { BadRequestException, Body, Controller, Headers, HttpCode, Post, UnauthorizedException } from "@nestjs/common";
import { timingSafeEqual } from "node:crypto";
import { LinkedInEventError, SocialEventError, SocialEventsService, TikTokEventError } from "./social-events";

function bearerMatches(header: string | undefined, secret: string | undefined): boolean {
  if (!secret || secret.length < 32 || !header?.startsWith("Bearer ")) return false;
  const given = Buffer.from(header.slice(7));
  const expected = Buffer.from(secret);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Social webhook events from the edge Worker, which verified the platform's
 * signature and kept the event in R2 first. Only the Worker reaches this path
 * (it answers /internal/* itself and never forwards it from outside); it
 * proves itself with INBOUND_SECRET, like inbound mail.
 *
 * 200: handled (the Worker moves the event to social/done/). 400: the event
 * can never be handled (moved to social/rejected/). Anything else: kept in
 * social/pending/ and retried by the Worker's cron.
 */
@Controller("internal")
export class SocialEventsController {
  constructor(private readonly events: SocialEventsService) {}

  @Post("social-events")
  @HttpCode(200)
  async receive(
    @Headers("authorization") authorization: string | undefined,
    @Headers("x-social-platform") platform: string | undefined,
    @Headers("x-social-event-id") eventId: string | undefined,
    @Body() body: unknown,
  ) {
    if (!bearerMatches(authorization, process.env.INBOUND_SECRET)) throw new UnauthorizedException();
    if (platform !== "meta" && platform !== "linkedin" && platform !== "tiktok") throw new BadRequestException("Unsupported platform");
    const id = /^[\w-]{1,64}$/.test(eventId ?? "") ? eventId! : "-";
    try {
      if (platform === "tiktok") return await this.events.handleTikTok(body, id);
      return platform === "linkedin" ? await this.events.handleLinkedIn(body, id) : await this.events.handleMeta(body, id);
    } catch (e) {
      if (e instanceof SocialEventError || e instanceof LinkedInEventError || e instanceof TikTokEventError) throw new BadRequestException(e.message);
      throw e;
    }
  }
}
