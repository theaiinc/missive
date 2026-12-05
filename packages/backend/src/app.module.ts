import { MiddlewareConsumer, Module, NestModule } from "@nestjs/common";
import { EventEmitterModule } from "@nestjs/event-emitter";
import { MissiveController } from "./missive.controller";
import { ConnectorController } from "./connector.controller";
import { FolderController } from "./folder.controller";
import { ChatController } from "./chat.controller";
import { RuleController } from "./rule.controller";
import { MissiveService } from "./missive.service";
import { SearchService } from "./search.service";
import { ChatService } from "./chat.service";
import { RuleService } from "./rule.service";
import { WebhookService } from "./webhook.service";
import { BillFeedService } from "./bill-feed.service";
import { SyncService } from "./sync.service";
import { ImapSyncService } from "./imap-sync.service";
import { SyncScheduler } from "./sync-scheduler";
import { ConnectorStore } from "./connector.store";
import { GmailSendService } from "./gmail-send.service";
import { SignatureController, SignatureService } from "./signature.service";
import { ImagesController, ImagesService } from "./images";
import { AttachmentsController } from "./attachments.controller";
import { ClientErrorsController } from "./client-errors.controller";
import { OrganizerService } from "./organizer.service";
import { DigestController } from "./digest.controller";
import { SystemEventService } from "./system-event.service";
import { SystemEventController } from "./system-event.controller";
import { StorageModule } from "./storage/storage.module";
import { AuthController } from "./auth/auth.controller";
import { AuthMiddleware } from "./auth/auth.middleware";
import { UsersService } from "./users.service";
import { MailboxService } from "./mailbox.service";
import { EncryptionBackfillService } from "./encryption-backfill.service";
import { MailboxController } from "./mailbox.controller";
import { ReplyController } from "./reply.controller";
import { ReplyService } from "./reply.service";
import { InviteController } from "./invite.controller";
import { AdminAccess, AdminController } from "./admin.controller";
import { GroupsService } from "./groups.service";
import { CalendarController } from "./calendar/calendar.controller";
import { CalendarService } from "./calendar/calendar.service";
import { PushController, PushService } from "./push.service";
import { ApiTokensController, ApiTokensService } from "./auth/api-tokens";
import { ApiTokenGrantController } from "./auth/api-token-grant";
import { DraftsController } from "./drafts.controller";
import { DraftsService } from "./drafts.service";
import { ChatAppsController, ChatHooksController } from "./chat-apps.controller";
import { ChatAppsService } from "./chat-apps.service";
import { SocialEventsController } from "./social/social-events.controller";
import { SocialEventsService } from "./social/social-events";
import { SocialController } from "./social/social.controller";
import { SocialService } from "./social/social.service";
import { SocialStore } from "./social/social-store";
import { SocialOutbox } from "./social/social-outbox";
import { SocialScheduler } from "./social/social-scheduler";
import { TeamsService } from "./social/teams.service";

@Module({
  imports: [EventEmitterModule.forRoot(), StorageModule],
  controllers: [AuthController, MailboxController, ReplyController, InviteController, AdminController, MissiveController, ConnectorController, FolderController, ChatController, RuleController, DigestController, SystemEventController, CalendarController, PushController, ApiTokensController, ApiTokenGrantController, SignatureController, ImagesController, AttachmentsController, ClientErrorsController, DraftsController, ChatAppsController, ChatHooksController, SocialEventsController, SocialController],
  providers: [UsersService, GroupsService, AdminAccess, MailboxService, MissiveService, SearchService, ChatService, RuleService, WebhookService, BillFeedService, SyncService, ImapSyncService, SyncScheduler, ConnectorStore, OrganizerService, SystemEventService, EncryptionBackfillService, CalendarService, PushService, ApiTokensService, GmailSendService, ReplyService, SignatureService, ImagesService, DraftsService, ChatAppsService, SocialEventsService, SocialService, SocialStore, SocialOutbox, SocialScheduler, TeamsService],
  exports: [MissiveService, SearchService, ChatService, RuleService, WebhookService, SyncService, ImapSyncService, ConnectorStore, OrganizerService, SystemEventService],
})
export class AppModule implements NestModule {
  /** Every route needs an Aegis session (or a personal API token) except sign-in, health and inbound mail (see AuthMiddleware). */
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(AuthMiddleware).forRoutes("*");
  }
}