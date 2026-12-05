import { Body, Controller, Delete, Get, Param, Post, Query, Res } from "@nestjs/common";
import type { Response } from "express";
import { SocialService } from "./social.service";
import { TeamsService } from "./teams.service";
import type { SocialActionKind } from "./social-types";

/**
 * The social inbox API (signed in). Every team route checks the person is in
 * the team's group (TeamsService.asMember) and then runs as the team, where
 * row-level security checks it again.
 */
@Controller("api/v1/social")
export class SocialController {
  constructor(
    private readonly social: SocialService,
    private readonly teams: TeamsService,
  ) {}

  @Get("teams")
  async myTeams() {
    return { teams: await this.teams.mine(), groupsWithoutInbox: await this.teams.groupsWithoutInbox() };
  }

  /** A group owner makes the group's shared inbox. */
  @Post("teams")
  createTeam(@Body() body: { groupId: string; name: string }) {
    return this.teams.create(body?.groupId, body?.name);
  }

  @Get("teams/:teamId/members")
  members(@Param("teamId") teamId: string) {
    return this.teams.asMember(teamId, () => this.teams.members(teamId));
  }

  @Get("teams/:teamId/accounts")
  accounts(@Param("teamId") teamId: string) {
    return this.social.accounts(teamId);
  }

  @Delete("teams/:teamId/accounts/:id")
  async disconnect(@Param("teamId") teamId: string, @Param("id") id: string) {
    await this.social.disconnect(teamId, id);
    return { disconnected: true };
  }

  /** Facebook Login for the team's Pages: the browser goes to the returned URL. */
  @Post("teams/:teamId/meta/authorize")
  metaAuthorize(@Param("teamId") teamId: string) {
    return this.social.metaAuthorize(teamId);
  }

  /** Facebook's redirect after the person chose their Pages (the Meta app's Valid OAuth Redirect URI). */
  @Get("meta/callback")
  async metaCallback(@Query("code") code: string | undefined, @Query("state") state: string | undefined, @Query("error") error: string | undefined, @Res() res: Response) {
    res.redirect(302, await this.social.metaCallback(code, state, error));
  }

  @Get("meta/pending/:state")
  pendingPages(@Param("state") state: string) {
    return this.social.pendingPages(state);
  }

  @Post("meta/pending/:state")
  connectPages(@Param("state") state: string, @Body() body: { pageIds: string[] }) {
    return this.social.connectPages(state, Array.isArray(body?.pageIds) ? body.pageIds.map(String) : []);
  }

  /** Google sign-in for the team's YouTube channel: the browser goes to the returned URL. */
  @Post("teams/:teamId/youtube/authorize")
  youtubeAuthorize(@Param("teamId") teamId: string) {
    return this.social.youtubeAuthorize(teamId);
  }

  /** Google's redirect after the consent screen (an Authorized redirect URI of the YouTube OAuth client). */
  @Get("youtube/callback")
  async youtubeCallback(@Query("code") code: string | undefined, @Query("state") state: string | undefined, @Query("error") error: string | undefined, @Res() res: Response) {
    res.redirect(302, await this.social.youtubeCallback(code, state, error));
  }

  @Get("youtube/pending/:state")
  pendingChannels(@Param("state") state: string) {
    return this.social.pendingChannels(state);
  }

  @Post("youtube/pending/:state")
  connectChannels(@Param("state") state: string, @Body() body: { channelIds: string[] }) {
    return this.social.connectChannels(state, Array.isArray(body?.channelIds) ? body.channelIds.map(String) : []);
  }

  /** LinkedIn sign-in for the team's company Page: the browser goes to the returned URL. */
  @Post("teams/:teamId/linkedin/authorize")
  linkedinAuthorize(@Param("teamId") teamId: string) {
    return this.social.linkedinAuthorize(teamId);
  }

  /** LinkedIn's redirect after the consent screen (an Authorized redirect URL of the LinkedIn app). */
  @Get("linkedin/callback")
  async linkedinCallback(@Query("code") code: string | undefined, @Query("state") state: string | undefined, @Query("error") error: string | undefined, @Res() res: Response) {
    res.redirect(302, await this.social.linkedinCallback(code, state, error));
  }

  @Get("linkedin/pending/:state")
  pendingOrganizations(@Param("state") state: string) {
    return this.social.pendingOrganizations(state);
  }

  @Post("linkedin/pending/:state")
  connectOrganizations(@Param("state") state: string, @Body() body: { organizationIds: string[] }) {
    return this.social.connectOrganizations(state, Array.isArray(body?.organizationIds) ? body.organizationIds.map(String) : []);
  }

  /** TikTok sign-in for the team's business account (comments only): the browser goes to the returned URL. */
  @Post("teams/:teamId/tiktok/authorize")
  tiktokAuthorize(@Param("teamId") teamId: string) {
    return this.social.tiktokAuthorize(teamId);
  }

  /**
   * TikTok's redirect after the consent page (the app's TikTok account holder
   * redirect URL, registered with a trailing slash). The code arrives as
   * `auth_code` (API for Business) or `code`.
   */
  @Get("tiktok/callback")
  async tiktokCallback(
    @Query("auth_code") authCode: string | undefined,
    @Query("code") code: string | undefined,
    @Query("state") state: string | undefined,
    @Query("error") error: string | undefined,
    @Res() res: Response,
  ) {
    res.redirect(302, await this.social.tiktokCallback(authCode || code, state, error));
  }

  @Get("tiktok/pending/:state")
  pendingTikTokAccounts(@Param("state") state: string) {
    return this.social.pendingTikTokAccounts(state);
  }

  @Post("tiktok/pending/:state")
  connectTikTokAccounts(@Param("state") state: string, @Body() body: { accountIds: string[] }) {
    return this.social.connectTikTokAccounts(state, Array.isArray(body?.accountIds) ? body.accountIds.map(String) : []);
  }

  @Get("teams/:teamId/inbox")
  inbox(@Param("teamId") teamId: string, @Query("status") status?: string) {
    return this.social.inbox(teamId, status === "done" || status === "all" ? status : "open");
  }

  @Get("teams/:teamId/threads/:threadId")
  thread(@Param("teamId") teamId: string, @Param("threadId") threadId: string) {
    return this.social.thread(teamId, threadId);
  }

  /** Reply, hide, delete, like (and DMs and private replies where the platform has them). */
  @Post("teams/:teamId/threads/:threadId/actions")
  act(
    @Param("teamId") teamId: string,
    @Param("threadId") threadId: string,
    @Body() body: { kind: SocialActionKind; text?: string; messageId?: string; hidden?: boolean; imageUrl?: string; tag?: "HUMAN_AGENT"; clientKey?: string },
  ) {
    return this.social.act(teamId, threadId, {
      kind: body?.kind,
      text: typeof body?.text === "string" ? body.text : undefined,
      messageId: typeof body?.messageId === "string" ? body.messageId : undefined,
      hidden: typeof body?.hidden === "boolean" ? body.hidden : undefined,
      imageUrl: typeof body?.imageUrl === "string" ? body.imageUrl : undefined,
      tag: body?.tag === "HUMAN_AGENT" ? "HUMAN_AGENT" : undefined,
      clientKey: typeof body?.clientKey === "string" ? body.clientKey : undefined,
    });
  }

  @Post("teams/:teamId/accounts/:accountId/posts/:postId/comments")
  comment(@Param("teamId") teamId: string, @Param("accountId") accountId: string, @Param("postId") postId: string, @Body() body: { text: string; clientKey?: string }) {
    return this.social.commentOnPost(teamId, accountId, postId, body?.text, body?.clientKey);
  }

  @Post("teams/:teamId/threads/:threadId/assign")
  async assign(@Param("teamId") teamId: string, @Param("threadId") threadId: string, @Body() body: { assigneeId: string | null }) {
    await this.social.assign(teamId, threadId, body?.assigneeId || null);
    return { ok: true };
  }

  @Post("teams/:teamId/threads/:threadId/notes")
  async note(@Param("teamId") teamId: string, @Param("threadId") threadId: string, @Body() body: { text: string }) {
    await this.social.addNote(teamId, threadId, body?.text);
    return { ok: true };
  }

  @Post("teams/:teamId/threads/:threadId/read")
  async read(@Param("teamId") teamId: string, @Param("threadId") threadId: string, @Body() body: { read?: boolean }) {
    await this.social.markRead(teamId, threadId, body?.read !== false);
    return { ok: true };
  }

  @Post("teams/:teamId/threads/:threadId/status")
  async status(@Param("teamId") teamId: string, @Param("threadId") threadId: string, @Body() body: { status: "open" | "done" }) {
    await this.social.setStatus(teamId, threadId, body?.status);
    return { ok: true };
  }
}
