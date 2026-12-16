import type {
  BlackoutImpactService,
  BookingLifecycleService,
  BookingCharges,
  BookingDepositService,
  BookingPaymentService,
  BookingService,
  CatalogueService,
  SlotService,
} from '@propsquare/application-bookings';
import type {
  AnnouncementService,
  MyAnnouncementService,
  ChannelSettingsService,
  NotificationRuleService,
  DeliveryLogService,
  InAppCentreService,
  PreferenceService,
  TemplateService,
  UsageService,
  WhatsAppTemplateAdminService,
  MessagingWebhookService,
} from '@propsquare/application-communications';
import type { AuditService } from '@propsquare/application-audit';
import type { AccessService, AuthService, UserProfile } from '@propsquare/application-identity';
import type { IdentityQueries } from '@propsquare/application-identity/public';
import type { PropertyRegistryQueries, PropertyRegistryService } from '@propsquare/application-property-registry';
import type { RegistrationService, ResidencyQueries, ResidencyService } from '@propsquare/application-residency';
import type { TenancyQueries, TenancyService, UploadSigner } from '@propsquare/application-tenancy';
import type {
  AccountService,
  CreditService,
  LotService,
  InvoiceRunService,
  OpeningService,
  BillingSettingsService,
  GatewayCredentialService,
  ParkingBillingService,
  PaymentSettingsService,
  CollectingEntityService,
  InvoiceService,
  NumberSeriesService,
  CatalogueService as ReceivablesCatalogueService,
  InvoiceDocumentLinks,
  StatementExportService,
  StatementService,
  ConsumerDocumentService,
  PaymentService as OfflinePaymentService,
  OnlinePaymentService,
  DocumentTemplateService,
  ReceiptDocumentLinks,
  ReceiptVerificationService,
  DailyCollectionsService,
  ConvenienceFeeService,
  SettlementImportService,
  SettlementLagService,
  ReceiptReprintService,
} from '@propsquare/application-receivables';

// DI tokens. NestJS code always uses @Inject(TOKEN): no reliance on emitted decorator metadata,
// so tsx and Vitest (esbuild) run the app unchanged (docs/iterations/I0.md).
export const READINESS_PROBE = Symbol('READINESS_PROBE');
export const APP_INFO = Symbol('APP_INFO');
export const CLOCK = Symbol('CLOCK');
export const SERVICES = Symbol('SERVICES');
export const IDENTITY_QUERIES = Symbol('IDENTITY_QUERIES');

export interface ReadinessProbe {
  database(): Promise<boolean>;
  redis(): Promise<boolean>;
}

export interface AppInfo {
  service: string;
  version: string;
  minClientVersion: string;
}

/** Application services the controllers call (built in the composition root). */
export interface AppServices {
  readonly tenancy: TenancyService;
  readonly tenancyQueries: TenancyQueries;
  readonly auth: AuthService;
  readonly access: AccessService;
  readonly identityQueries: IdentityQueries & { profile(userId: string): Promise<UserProfile | null> };
  readonly audit: AuditService;
  readonly uploads: UploadSigner;
  readonly registry: PropertyRegistryService;
  readonly registryQueries: PropertyRegistryQueries;
  readonly residency: ResidencyService;
  readonly residencyQueries: ResidencyQueries;
  readonly registration: RegistrationService;
  readonly catalogue: CatalogueService;
  /** OQ-53: bookings a blackout affects, staff list (read only). */
  readonly blackoutImpact: BlackoutImpactService;
  readonly slots: SlotService;
  readonly bookings: BookingService;
  readonly lifecycle: BookingLifecycleService;
  /** I6 slice 8 (BKG-12, OQ-220): staff's deposit decision of an ended booking (flag bkg.deposit_release). */
  readonly deposits: BookingDepositService;
  /** I6 slice 3 (BKG-04, PAY-01): the payment order of a consumer's held paid booking (Receivables' BookingCheckout). */
  readonly bookingPayments: BookingPaymentService;
  /** I6 slice 1 (OQ-208): Receivables' published booking-charge query, as the BookingCharges port of Bookings. */
  readonly bookingCharges: BookingCharges;
  /** I4 slice 1: collecting entity (RWA-01), billing settings (BIL-04) and number series (ADM-04). */
  readonly receivables: {
    readonly entities: CollectingEntityService;
    readonly settings: BillingSettingsService;
    /** I4 slice 9 (PRK-09): the parking charge terms of a property (flag prk.billing). */
    readonly parking: ParkingBillingService;
    /** I5 slice 1 (PAY-02, BR-PAY-06/07, OQ-103): the payment settings of a property. */
    readonly payments: PaymentSettingsService;
    /** I5 slice 1 (PAY-08): the write-only gateway credential of a collecting entity. */
    readonly gateway: GatewayCredentialService;
    /** I5 slice 2 (PAY-04, PAY-06, RCT-01, RCT-02, BR-PAY-06/07): offline payments, decisions, receipts and the /me reads. */
    readonly offlinePayments: OfflinePaymentService;
    /** I5 slice 4 (PAY-01 to PAY-03): online orders, server verification and the Razorpay webhook. */
    readonly online: OnlinePaymentService;
    readonly series: NumberSeriesService;
    /** I4 slice 2: ad-hoc invoices, cancellation (BIL-08, BIL-10) and the billable accounts (BR-MNY-04). */
    readonly invoices: InvoiceService;
    readonly accounts: AccountService;
    /** I4 slice 3: the reversal of a credit application (OQ-62) and the opening-balance import (BIL-11). */
    readonly credits: CreditService;
    readonly lots: LotService;
    readonly runs: InvoiceRunService;
    readonly openings: OpeningService;
    /** I4 slice 7 (BIL-07, API-07): signed links to rendered invoice PDFs. */
    readonly documents: InvoiceDocumentLinks;
    /** I4 slice 7 (BIL-13): the statement of an account and its exports. */
    readonly statements: StatementService;
    readonly statementExports: StatementExportService;
    /** BR-ACC-02: the consumer's reads of accounts, invoices, PDFs, statements and exports over /me. */
    readonly consumer: ConsumerDocumentService;
    /** I4 slice 4: charge heads (BIL-01), fee plans (BIL-02), assignments (BIL-03) and plan resolution (BR-BIL-02). */
    readonly catalogue: ReceivablesCatalogueService;
    /** I5 slice 6 (RCT-04, OQ-100): the per-property document template and its image uploads. */
    readonly templates: DocumentTemplateService;
    /** I5 slice 6 (RCT-01, RCT-05, API-07): the receipt PDF links (staff and /me) and the staff instrument link. */
    readonly receiptDocuments: ReceiptDocumentLinks;
    /** I5 slice 7 (PAY-10, OQ-99): the daily collection summary by mode and collector. */
    readonly collections: DailyCollectionsService;
    /** I5 slice 9 (PAY-09, flag pay.convenience_fee): the convenience fee rules and the day's fee line. */
    readonly convenienceFees: ConvenienceFeeService;
    /** I5 slice 9 (PAY-11, flag pay.settlement_import): settlement report uploads, imports and their outcomes. */
    readonly settlements: SettlementImportService;
    /** I5 slice 9 fix (PAY-11, R6): the stored settlement lag. */
    readonly settlementLag: SettlementLagService;
    /** I5 slice 9 (RCT-07, flag rct.duplicate_reprint): receipt re-prints and re-sends. */
    readonly reprints: ReceiptReprintService;
    /** I5 slice 6 (RCT-08, OQ-98): the public receipt verification (unauthenticated). */
    readonly verification: ReceiptVerificationService;
    /** OQ-85: the keyed request hash of a receivables write (the presentation layer never holds the key). */
    readonly requestHash: (input: { method: string; route: string; body: unknown }) => string;
  };
  /** I7 slice 1 (COM-05, COM-15): notification templates and the platform's WhatsApp template mappings. */
  readonly communications: {
    readonly templates: TemplateService;
    readonly whatsappTemplates: WhatsAppTemplateAdminService;
    /** I7 slice 2 (COM-06, OQ-330): own preferences and WhatsApp consent. */
    readonly preferences: PreferenceService;
    /**
     * R14 m6: the demo seed's own instance, which records consent with source `seed`. Bound only in development and test (the
     * seed refuses any other target) and injected into no controller; the API instance above always records `me_preferences`.
     */
    readonly seedPreferences?: PreferenceService;
    /** I7 slice 2 (COM-08): the channels a property enables. */
    readonly channelSettings: ChannelSettingsService;
    /** I7 slice 2 (BR-COM-06, OQ-336): metering, the usage read and the announcement quota query (slices 3 and 7). */
    readonly usage: UsageService;
    /** I7 slice 3 (COM-01): the caller's in-app centre. */
    readonly inApp: InAppCentreService;
    /** I7 slice 3 (COM-07): the property's delivery log. */
    readonly deliveryLog: DeliveryLogService;
    /** I7 slice 4 (COM-07, COM-15, ADR-0018): the provider status webhooks (unauthenticated; signature only). */
    readonly webhooks: MessagingWebhookService;
    /** I7 slice 6 (COM-03): the property's dues reminder schedule. */
    readonly notificationRules: NotificationRuleService;
    /** I7 slice 7 (COM-04): the property's announcements (the fan-out and the scheduler run in the worker). */
    readonly announcements: AnnouncementService;
    /** I7 slice 7 (COM-04, BR-ACC-02): the announcements addressed to the caller. */
    readonly myAnnouncements: MyAnnouncementService;
  };
}
