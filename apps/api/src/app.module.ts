import { Module, type DynamicModule } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import type { Clock } from '@propsquare/shared-kernel';
import {
  APP_INFO,
  CLOCK,
  IDENTITY_QUERIES,
  READINESS_PROBE,
  SERVICES,
  type AppInfo,
  type AppServices,
  type ReadinessProbe,
} from './composition/tokens';
import { HealthController } from './health/health.controller';
import { AuthGuard } from './http/auth.guard';
import { IdempotencyInterceptor } from './http/idempotency';
import { MessagingWebhookController } from './modules/communications-webhooks.controller';
import { AuditController } from './modules/audit.controller';
import { AmenitiesController } from './modules/amenities.controller';
import { BookingsController } from './modules/bookings.controller';
import { ReceivablesController } from './modules/receivables.controller';
import { ReceivablesPaymentsController } from './modules/receivables-payments.controller';
import { ConsumerP1Controller, ReceivablesP1Controller } from './modules/receivables-p1.controller';
import {
  ConsumerPaymentsController,
  ReceivablesOfflinePaymentsController,
} from './modules/receivables-offline-payments.controller';
import {
  ConsumerOnlinePaymentsController,
  RazorpayWebhookController,
  ReceivablesOnlinePaymentsController,
} from './modules/receivables-online-payments.controller';
import { InvoicesController } from './modules/invoices.controller';
import {
  ConsumerReceiptDocumentsController,
  PublicReceiptVerificationController,
  ReceiptDocumentsController,
} from './modules/receipt-documents.controller';
import { StatementsController } from './modules/statements.controller';
import { ConsumerDocumentsController } from './modules/consumer-documents.controller';
import { ReceivablesCatalogueController } from './modules/receivables-catalogue.controller';
import { ReceivablesRunsController } from './modules/receivables-runs.controller';
import { AdvanceLotController, CreditController, OpeningController } from './modules/receivables-credit.controller';
import { ParkingController } from './modules/parking.controller';
import { StructureController } from './modules/structure.controller';
import { UnitsController } from './modules/units.controller';
import { MembersController } from './modules/members.controller';
import {
  FamilyInvitationsController,
  JoinCodeController,
  JoinRequestsController,
} from './modules/registration.controller';
import { AuthController } from './modules/auth.controller';
import { MeController } from './modules/me.controller';
import { PlatformController } from './modules/platform.controller';
import {
  AnnouncementsController,
  CommunicationSettingsController,
  DeliveryLogController,
  MyAnnouncementsController,
  MyNotificationPreferencesController,
  MyNotificationsController,
  NotificationTemplatesController,
  NotificationRulesController,
  NotificationUsageController,
  PlatformMessagingController,
} from './modules/communications.controller';
import { PropertiesController } from './modules/properties.controller';
import { TenantController } from './modules/tenant.controller';

export interface AppDependencies {
  readiness: ReadinessProbe;
  info: AppInfo;
  clock: Clock;
  /** Absent only in the health-only test app. */
  services?: AppServices;
}

/** Root module. Each context contributes thin controllers; all logic lives in application services. */
@Module({})
export class AppModule {
  static forRoot(deps: AppDependencies): DynamicModule {
    const base = [
      { provide: READINESS_PROBE, useValue: deps.readiness },
      { provide: APP_INFO, useValue: deps.info },
      { provide: CLOCK, useValue: deps.clock },
    ];
    if (!deps.services) return { module: AppModule, controllers: [HealthController], providers: base };
    return {
      module: AppModule,
      controllers: [
        HealthController,
        ReceivablesController,
        ReceivablesPaymentsController,
        // I5 slice 9 (Q-12): the P1 routes behind their flags.
        ReceivablesP1Controller,
        ConsumerP1Controller,
        ReceivablesOfflinePaymentsController,
        ConsumerPaymentsController,
        ReceivablesOnlinePaymentsController,
        ConsumerOnlinePaymentsController,
        RazorpayWebhookController,
        ReceiptDocumentsController,
        ConsumerReceiptDocumentsController,
        PublicReceiptVerificationController,
        InvoicesController,
        StatementsController,
        ConsumerDocumentsController,
        ReceivablesCatalogueController,
        ReceivablesRunsController,
        CreditController,
        AdvanceLotController,
        OpeningController,
        AuthController,
        MeController,
        PlatformController,
        TenantController,
        PropertiesController,
        AuditController,
        StructureController,
        UnitsController,
        ParkingController,
        MembersController,
        JoinCodeController,
        JoinRequestsController,
        FamilyInvitationsController,
        AmenitiesController,
        BookingsController,
        // I7 slice 1 (COM-05, COM-15): notification templates and the platform's WhatsApp mappings.
        NotificationTemplatesController,
        PlatformMessagingController,
        // I7 slice 2 (COM-06, COM-08, BR-COM-06): preferences, property channels and usage.
        MyNotificationPreferencesController,
        CommunicationSettingsController,
        NotificationUsageController,
        // I7 slice 3 (COM-01, COM-07): the in-app centre and the delivery log (appended, R12).
        MyNotificationsController,
        DeliveryLogController,
        // I7 slice 4 (COM-07, COM-15): the provider status webhook (appended, R12).
        MessagingWebhookController,
        // I7 slice 6 (COM-03): the dues reminder schedule (appended, R12).
        NotificationRulesController,
        // I7 slice 7 (COM-04): announcements and /me/announcements (appended, R12).
        AnnouncementsController,
        MyAnnouncementsController,
      ],
      providers: [
        ...base,
        { provide: SERVICES, useValue: deps.services },
        { provide: IDENTITY_QUERIES, useValue: deps.services.identityQueries },
        // IAM-05: authentication on every route except those marked @Public().
        { provide: APP_GUARD, useClass: AuthGuard },
        // ADR-0007: Idempotency-Key validation on routes marked @Idempotent() (after the guard).
        { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
      ],
    };
  }
}
