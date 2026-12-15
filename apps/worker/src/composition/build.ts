// Composition root of the worker: the only place where the residency and identity consumers are bound to their adapters (CLAUDE.md §4).
import {
  createStaffNameQueries,
  createStaffRecipientQueries,
  createUserContactQueries,
  MemberInvitationRequest,
  JoinApprovalGrant,
  SecretMessageInvitationSender,
  type InvitationSender,
  type TenancyLookup,
} from '@propsquare/application-identity';
import {
  InvitationLinker,
  MemberInvitationCorrelator,
  createResidencyAudienceQueries,
  createResidencyQueries,
} from '@propsquare/application-residency';
import { createPropertyRegistryQueries } from '@propsquare/application-property-registry';
import { PgPropertyRegistryUnitOfWork } from '@propsquare/infrastructure-property-registry';
import { createTenancyQueries } from '@propsquare/application-tenancy';
import {
  AnnouncementAttachmentPurge,
  AnnouncementFanOut,
  AnnouncementScheduler,
  createAnnouncementTitleQuery,
  CallbackProcessor,
  DispatchService,
  DuesReminderScheduler,
  SecretMessageService,
  IntakeService,
  PreferenceBackfill,
  PreferenceSeeder,
  QUIET_HOURS_FLAG,
  RecordedWhatsAppConsent,
  CallbackPurge,
  SecretMessagePurge,
  UnmatchedCallbackCheck,
  UsageAlertCheck,
  UsageService,
  type CommunicationsSettingsDeps,
  type DeliveryDeps,
  type EmailChannel,
  type WhatsAppChannel,
} from '@propsquare/application-communications';
import {
  NotConfiguredEmailChannel,
  NotConfiguredWhatsAppChannel,
  PgCommunicationsAnnouncementUnitOfWork,
  PgCommunicationsDeliveryUnitOfWork,
  PgCommunicationsReminderUnitOfWork,
  PgCommunicationsOpsSettings,
  PgCommunicationsSettingsUnitOfWork,
  PgUnmatchedCallbackStore,
  HmacDestinationHasher,
  PgSecretMessagePurgeStore,
  PgSharedAlertWindows,
  SECRET_DESTINATION_HMAC_LABEL,
  PgSecretMessageUnitOfWork,
} from '@propsquare/infrastructure-communications';
import { FakeInvitationSender, HmacSecretHasher, PgIdentityUnitOfWork } from '@propsquare/infrastructure-identity';
import { PgBookingsUnitOfWork } from '@propsquare/infrastructure-bookings';
import { PgResidencyUnitOfWork } from '@propsquare/infrastructure-residency';
import { PgTenancyUnitOfWork } from '@propsquare/infrastructure-tenancy';
import {
  BookingRefunds,
  BookingSettlement,
  createAnnouncementAudienceQueries,
  createDuesReminderQueries,
  createNoticeDisplayQueries,
  type DuesReminderQueries,
  DepositReleases,
  DEFAULT_SIGNED_LINK_SECONDS,
  InvoiceDocumentService,
  InvoiceRunPoster,
  ReceiptAttachmentQuery,
  ReceiptDocumentService,
  ReceivablesCatalogueNotifier,
  ReceivablesNotifier,
  SettlementUnmatchedAlerter,
  StatementExportService,
  type InvoicePdfRenderer,
  type ReceiptFactSources,
  type ReceiptPdfRenderer,
  type ReceiptTokenRenderReader,
  type ReceivablesObjectStore,
  type StatementPdfRenderer,
} from '@propsquare/application-receivables';
import { PgReceivablesUnitOfWork } from '@propsquare/infrastructure-receivables';
import { backfillJobIdOf, PREFERENCE_BACKFILL_JOB } from '../communications/jobs';
import type { Pool, ScheduleQueue } from '@propsquare/platform';
import type { Clock, IdGenerator } from '@propsquare/shared-kernel';
import { createHmac } from 'node:crypto';
import {
  BookingNotifier,
  BookingPaymentDecider,
  BookingStaffNotifier,
  createBookingNoticeDisplayQueries,
} from '@propsquare/application-bookings';
import {
  bookingDepositNoticeHandlers,
  bookingPaymentHandlers,
  bookingRefundNoticeHandlers,
  bookingUnplacedNoticeHandlers,
} from '../bookings/payment-saga-handlers';
import { bookingRefundHandlers } from '../receivables/booking-refund-handlers';
import { depositReleaseHandlers } from '../receivables/deposit-release-handlers';
import { bookingSettlementHandlers } from '../receivables/booking-settlement-handlers';
import { bookingNotificationHandlers } from '../bookings/notification-handlers';
import { bookingStaffHandlers } from '../bookings/staff-notifier-handlers';
import { receivablesCatalogueHandlers } from '../receivables/catalogue-notifier-handlers';
import { ReceiptReprintRenderedNotificationHandler } from '../receivables/receipt-copy-handlers';
import { SettlementUnmatchedAlertHandler } from '../receivables/settlement-alert-handler';
import { EventDispatcher } from '../dispatcher';
import { JoinApprovalGrantHandler } from '../identity/join-approval-grant.handler';
import { MemberInvitationRequestHandler } from '../identity/member-invitation-request.handler';
import { InvitationCreatedCorrelationHandler } from '../residency/invitation-created.handler';
import { InvoiceRunPostHandler } from '../receivables/invoice-run-post.handler';
import {
  InvoicePostedNotificationHandler,
  PaymentSucceededNotificationHandler,
  ReceiptRenderedNotificationHandler,
} from '../receivables/notification-handler';
import { receivablesWorkerDeps } from './receivables-deps';
import { GatewayEventReceivedHandler, type StoredGatewayEventApplier } from '../receivables/gateway-event.handler';
import { InvitationAcceptedLinkHandler } from '../residency/invitation-accepted.handler';
import { preferenceHandlers } from '../communications/preference-handlers';
import { deliveryHandlers } from '../communications/delivery-handlers';

export interface WorkerDeps {
  /** Runtime role (ps_app, RLS enforced): consumers write their own context under the tenant of the event. */
  readonly pool: Pool;
  /**
   * I7 slice 4 fix (R28 M1, R29 nit, OQ-381): the cross-tenant role (ps_system) the communications platform jobs call their definer
   * functions with (re-match candidates, the unmatched alert, the purge): they only enumerate and fan out; each re-match runs in
   * its tenant's transaction on `pool`. Omitted (tests without these jobs): `pool`, where those functions are refused (fail closed).
   */
  readonly systemPool?: Pool;
  /**
   * R67 (T-n1): the environment the worker runs in (NODE_ENV). Outside development and test, `systemPool` is required: the worker
   * refuses to start without it (see platformPoolOf). A composition that names no environment is treated as production.
   */
  readonly nodeEnv: string;
  /** Key-encryption key for audit PII (ADR-0014); the audit rows written by a consumer are encrypted like the API's. */
  readonly kek: Buffer;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  /**
   * Pepper of the invitation token derivation (M6). It must be identical on every worker and API instance, since
   * the token of a retried request is derived again and must hash to the stored value (AUTH_OTP_PEPPER).
   */
  readonly pepper: string;
  /**
   * R32 m7: the secret-message destination HMAC key and its version (main resolves it: the dedicated key outside development and
   * test). Omitted: version 1 derived from the pepper (development and test).
   */
  readonly destinationKey?: { readonly key: Buffer; readonly version: number };
  /** Delivery of invitation tokens. Production binds the messaging adapter. */
  readonly invitationSender: InvitationSender;
  /** Tenancy facts for invitations. Omitted in production (read from the tenancy context); tests may fake the port. */
  readonly tenancy?: TenancyLookup;
  /**
   * I7 slice 3 (COM-01, ADR-0018): the email and WhatsApp adapters dispatch sends through (main chooses them from configuration;
   * the fakes only in development and test). Omitted: every send fails closed with `not_configured`. The I3 to I6 notifiers no
   * longer take a notification port: they write a notice request into their own outbox (OQ-342).
   */
  readonly messaging?: { readonly email: EmailChannel; readonly whatsapp: WhatsAppChannel };
  /**
   * I7 slice 7 fix (R50 M1, OQ-422): the object store of the announcement uploads (the API's signed-upload bucket), so the hourly
   * purge removes the objects of uploads never confirmed. Omitted: no purge port is bound and the job is not scheduled.
   */
  readonly announcementObjects?: { deleteObject(key: string): Promise<void> };
  /**
   * R25 M4: the schedule queue a deferred intake asks for its tenant's preference backfill on (main.ts binds the scheduler's
   * BullMQ queue). Without it (tests that need no queue) the backfill runs in the asking intake before it defers.
   */
  readonly backfillQueue?: ScheduleQueue;
  /** Tests only: the published queries of other contexts that delivery reads, faked at their boundary. */
  readonly deliveryQueries?: Partial<
    Pick<
      DeliveryDeps,
      | 'properties'
      | 'plans'
      | 'members'
      | 'userContacts'
      | 'staffNames'
      | 'staff'
      | 'consent'
      | 'display'
      | 'receiptAttachments'
      | 'invoiceStatus'
    >
  >;
  /** BR-COM-04: the retry jitter in [0, 1) (Math.random when omitted; fixed in tests). */
  readonly jitter?: () => number;
  /**
   * BIL-07: the invoice PDF consumer's deps (the renderer and the object store). Production always passes them (main.ts);
   * a composition without them does not register the consumer.
   */
  readonly invoicePdf?: {
    readonly renderer: InvoicePdfRenderer & StatementPdfRenderer & Partial<ReceiptPdfRenderer>;
    readonly objects: ReceivablesObjectStore;
    readonly log: (line: Record<string, unknown>) => void;
    /** BIL-07: the shutdown hook of the renderer's headless browser (main awaits it on SIGTERM and SIGINT). */
    readonly close?: () => Promise<void>;
  };
  /**
   * I5 slice 4 fix (OQ-143, ADR-0016): the online payment system entry that applies stored gateway events (the webhook's
   * backstop). Production always passes it (main.ts); a composition without it does not register the consumer.
   */
  readonly gatewayEvents?: StoredGatewayEventApplier;
  /**
   * I5 slice 6 (RCT-08, OQ-120): the renderer-only read of receipt tokens and the web origin of the verification page. Production
   * always passes both (main.ts); a composition without them renders no receipt (the render queue's receipt jobs then fail).
   */
  readonly receiptTokens?: ReceiptTokenRenderReader;
  readonly webBaseUrl?: string;
  /** I5 slice 6 fix (m4, NFR-13): the alert sink of the receipt render latency (receipt_render_slow); main passes it. */
  readonly alerts?: { alert(name: string, context: Readonly<Record<string, unknown>>): void };
  /**
   * I6 slice 4 (ADR-0006 steps 4 to 6): register the paid booking saga's consumers (Bookings on the payment events, Receivables on
   * the Bookings decisions). Production always passes it (main.ts); the worker suites of earlier slices compose without it.
   */
  readonly paidBookingSaga?: boolean;
  /**
   * I7 slice 5 (COM-02, OQ-91, OQ-261, OQ-321, OQ-332): register the consumers of the completed catalogue (the receivables
   * catalogue notifier and the bookings staff notifier). Production always passes it (main.ts); the worker suites of earlier
   * slices compose without it.
   */
  readonly catalogueNotices?: boolean;
  /** I6 slice 4 (NFR-13): the counters and alerts of the saga consumers (ids and codes only); main passes the logging monitor. */
  readonly sagaMonitor?: {
    count(metric: string, attrs: Readonly<Record<string, string>>): void;
    alert(name: string, attrs: Readonly<Record<string, string>>): void;
  };
}

/** Every event consumer of the worker, registered once. */
export function buildDispatcher(deps: WorkerDeps): EventDispatcher {
  const residencyUow = new PgResidencyUnitOfWork({ pool: deps.pool, kek: deps.kek, ids: deps.ids, clock: deps.clock });
  // D2 (BR-MNY-06): residency's "today" is the property-local date; the zones come from tenancy's published query.
  const residencyZones = createTenancyQueries(
    new PgTenancyUnitOfWork({ pool: deps.pool, kek: deps.kek, ids: deps.ids, clock: deps.clock }),
  );
  const residencyQueries = createResidencyQueries(residencyUow, deps.clock, {
    timezones: async (t, ids) =>
      ids.length === 0
        ? new Map()
        : new Map((await residencyZones.getProperties(t, ids)).map((b) => [b.id, b.timezone] as const)),
  });
  const linker = new InvitationLinker({ uow: residencyUow });
  const correlator = new MemberInvitationCorrelator({ uow: residencyUow });
  const identityUow = new PgIdentityUnitOfWork({ pool: deps.pool, kek: deps.kek, ids: deps.ids, clock: deps.clock });
  const grant = new JoinApprovalGrant({ uow: identityUow, ids: deps.ids, clock: deps.clock });
  const tenancy = deps.tenancy ?? tenancyLookupOf(deps);
  const invitations = new MemberInvitationRequest({
    uow: identityUow,
    ids: deps.ids,
    clock: deps.clock,
    hasher: new HmacSecretHasher(deps.pepper),
    sender: deps.invitationSender,
    tenancy,
    targets: { invitationTargetOfMember: (input) => residencyQueries.invitationTargetOfMember(input) },
  });
  const bookingsUow = new PgBookingsUnitOfWork({ pool: deps.pool, kek: deps.kek, ids: deps.ids, clock: deps.clock });
  const bookingNotifier = new BookingNotifier({ uow: bookingsUow });
  const dispatcher = new EventDispatcher()
    .register(new InvitationAcceptedLinkHandler(linker))
    .register(new JoinApprovalGrantHandler(grant))
    .register(new MemberInvitationRequestHandler(invitations))
    .register(new InvitationCreatedCorrelationHandler(correlator));
  // I4 slice 5 (BIL-05): the run poster posts a run's ready batches; its units are read through no published query.
  const receivablesUow = new PgReceivablesUnitOfWork({
    pool: deps.pool,
    kek: deps.kek,
    ids: deps.ids,
    clock: deps.clock,
  });
  const receivablesTenancy = createTenancyQueries(
    new PgTenancyUnitOfWork({ pool: deps.pool, kek: deps.kek, ids: deps.ids, clock: deps.clock }),
  );
  const runPoster = new InvoiceRunPoster({
    uow: receivablesUow,
    ids: deps.ids,
    clock: deps.clock,
    properties: {
      find: async (t, p) => {
        const brief = (await receivablesTenancy.getProperties(t, [p]))[0];
        return brief ? { timezone: brief.timezone, archived: brief.status === 'archived', name: brief.name } : null;
      },
    },
    parties: {
      // A6: the poster bills the occupant stored at the preview with its item; it reads only the names of the members.
      members: async (t, p, memberIds) =>
        (await residencyQueries.getMembers(t, p, [...memberIds])).map((m) => ({
          id: m.id,
          name: m.name,
          status: m.status,
        })),
    },
  });
  // BKG-10: member notifications for the bookings events (ADR-0006 inbox): each writes a notice request (I7 slice 3, OQ-342).
  for (const handler of bookingNotificationHandlers(bookingNotifier)) dispatcher.register(handler);
  dispatcher.register(new InvoiceRunPostHandler(runPoster));
  // I5 slice 0 (BIL-07, BIL-13): the documents are not rendered by domain-event consumers any more; they render through the
  // render queue (apps/worker/src/render), so one event never renders a document twice (see renderServicesOf).
  // OQ-145: the paid-meanwhile notice reads the primary billing contact through residency's published query.
  const receivablesParties = receivablesWorkerDeps({
    pool: deps.pool,
    kek: deps.kek,
    ids: deps.ids,
    clock: deps.clock,
  }).parties;
  const receivablesNotifier = new ReceivablesNotifier({
    uow: receivablesUow,
    contacts: receivablesParties,
    clock: deps.clock,
  });
  dispatcher.register(new InvoicePostedNotificationHandler(receivablesNotifier));
  // I7 slice 5 (COM-02, OQ-91, OQ-261, OQ-321, OQ-332): the rest of the catalogue. Payment failed, cheque bounced, payment
  // reversed, the invoice run events and the two staff payment requests; the bookings staff notices on their own consumer.
  if (deps.catalogueNotices) {
    const catalogue = new ReceivablesCatalogueNotifier({
      uow: receivablesUow,
      contacts: receivablesParties,
      clock: deps.clock,
    });
    for (const handler of receivablesCatalogueHandlers(catalogue)) dispatcher.register(handler);
    for (const handler of bookingStaffHandlers(new BookingStaffNotifier({ uow: bookingsUow })))
      dispatcher.register(handler);
  }
  // I5 slice 4 (BR-PAY-03): the payer of an online payment that became advance is told (notification port fake until I7).
  dispatcher.register(new PaymentSucceededNotificationHandler(receivablesNotifier));
  // I5 slice 6 (RCT-05): a rendered receipt goes to its payer on the enabled channels (notification port fake until I7).
  dispatcher.register(new ReceiptRenderedNotificationHandler(receivablesNotifier));
  // I5 slice 9 (RCT-07): a rendered re-send goes to the payer. Fix pass (R5): a requested copy is rendered by the render queue
  // (`receipt_copy`, at a lower priority, one in flight), no longer here.
  dispatcher.register(new ReceiptReprintRenderedNotificationHandler(receivablesNotifier));
  // I5 slice 9 fix (PAY-11, C6, NFR-13): the unmatched alert of a settlement import, from its outbox event (once per event).
  dispatcher.register(
    new SettlementUnmatchedAlertHandler(
      new SettlementUnmatchedAlerter({ uow: receivablesUow, alerts: deps.alerts ?? { alert: () => undefined } }),
    ),
  );
  // I5 slice 4 fix (OQ-143): the backstop of the payment webhook applies a stored event the inline fast path did not.
  if (deps.gatewayEvents) dispatcher.register(new GatewayEventReceivedHandler(deps.gatewayEvents));
  // I6 slice 4 (ADR-0006 steps 4 to 6): the paid booking saga. Bookings decides on each booking payment (and its reversal);
  // Receivables posts the booking invoice from the snapshot, settles it from the reserved lot, or releases the reservation.
  if (deps.paidBookingSaga) {
    const monitor = deps.sagaMonitor ?? { count: () => undefined, alert: () => undefined };
    const decider = new BookingPaymentDecider({
      uow: bookingsUow,
      ids: deps.ids,
      clock: deps.clock,
      monitor,
    });
    for (const handler of bookingPaymentHandlers(decider)) dispatcher.register(handler);
    // Fix F12 (BKG-10): the payer's unplaced notice from the committed payment-unplaced.v1.
    for (const handler of bookingUnplacedNoticeHandlers(decider)) dispatcher.register(handler);
    const settlement = new BookingSettlement(
      receivablesWorkerDeps({ pool: deps.pool, kek: deps.kek, ids: deps.ids, clock: deps.clock }),
      { issue: async () => refusedTokens() },
      monitor,
    );
    for (const handler of bookingSettlementHandlers(settlement)) dispatcher.register(handler);
    // I6 slice 5 (BR-BKG-05, OQ-210, BKG-10): Receivables credits each refund due; Bookings tells the member it was credited.
    // I6 slice 5 fix (F2, F3, F7; NFR-13): the refund consumer alerts what it cannot place or must keep reserved.
    const refunds = new BookingRefunds(
      receivablesWorkerDeps({ pool: deps.pool, kek: deps.kek, ids: deps.ids, clock: deps.clock }),
      monitor,
    );
    for (const handler of bookingRefundHandlers(refunds)) dispatcher.register(handler);
    for (const handler of bookingRefundNoticeHandlers(decider)) dispatcher.register(handler);
    // I6 slice 8 (BKG-12, OQ-220, R13, BKG-10): Receivables credits each deposit decision (capped at the deposit received, applied
    // first to what the booking invoice owes); Bookings tells the member it was released or forfeited.
    const deposits = new DepositReleases(
      receivablesWorkerDeps({ pool: deps.pool, kek: deps.kek, ids: deps.ids, clock: deps.clock }),
      monitor,
    );
    for (const handler of depositReleaseHandlers(deposits)) dispatcher.register(handler);
    for (const handler of bookingDepositNoticeHandlers(decider)) dispatcher.register(handler);
  }
  // I7 slice 2 (OQ-329): Communications seeds and mirrors the member preferences from residency's events (ADR-0006 inbox).
  const communications = communicationsWorkerPorts(deps);
  for (const handler of preferenceHandlers(communications.seeder)) dispatcher.register(handler);
  // I7 slice 3 (COM-01, ADR-0018): intake of every producing context's notice requests and of the plan-limit alert, and dispatch.
  // I7 slice 6 (COM-03): the dues reminder occurrences go through intake too (appended after the earlier consumers).
  for (const handler of deliveryHandlers({
    intake: communications.intake,
    dispatch: communications.dispatch,
    callbacks: communications.callbacks,
    reminders: communications.intake,
    // I7 slice 7 (COM-04): the announcement fan-out (appended last).
    announcements: communications.announcementFanOut,
    // I7 slice 7 fix (R47): the author's in-app notice of an auto-cancelled announcement (appended last).
    announcementNotices: communications.intake,
    // I7 slice 8 fix (R54, R57): the timed dispatch of held messages and the property zone consumer of the holds (appended last).
    timedDispatch: communications.dispatch,
    zones: communications.dispatch,
  }))
    dispatcher.register(handler);
  return dispatcher;
}

/**
 * I5 slice 0 (BIL-07, BIL-13): the render services of the render queue's processor, on the document deps of the S3 settings. The
 * same services the event adapters use; the statement service is bound only when its renderer is.
 */
export function renderServicesOf(deps: WorkerDeps): {
  readonly invoices: InvoiceDocumentService;
  readonly statements: StatementExportService | undefined;
  readonly receipts: ReceiptDocumentService | undefined;
} {
  if (!deps.invoicePdf) throw new Error('the render queue needs the document deps (BIL-07)');
  const uow = new PgReceivablesUnitOfWork({ pool: deps.pool, kek: deps.kek, ids: deps.ids, clock: deps.clock });
  const invoices = new InvoiceDocumentService({
    uow,
    objects: deps.invoicePdf.objects,
    renderer: deps.invoicePdf.renderer,
    clock: deps.clock,
    ids: deps.ids,
  });
  // BIL-13: the statement renderer reads its ledger through the receivables deps of this composition (the same ports).
  const statements = new StatementExportService(
    receivablesWorkerDeps({ pool: deps.pool, kek: deps.kek, ids: deps.ids, clock: deps.clock }),
    { objects: deps.invoicePdf.objects, renderer: deps.invoicePdf.renderer, linkSeconds: DEFAULT_SIGNED_LINK_SECONDS },
  );
  // I5 slice 6 (RCT-01, RCT-03): the receipt renderer, on the same deps, the token reader and the published facts.
  const renderer = deps.invoicePdf.renderer;
  const receipts =
    deps.receiptTokens && deps.webBaseUrl && renderer.renderReceipt
      ? new ReceiptDocumentService({
          uow,
          objects: deps.invoicePdf.objects,
          renderer: { renderReceipt: (d, t) => renderer.renderReceipt!(d, t) },
          clock: deps.clock,
          ids: deps.ids,
          tokens: deps.receiptTokens,
          sources: receiptFactSources(deps),
          webBaseUrl: deps.webBaseUrl,
          log: deps.invoicePdf.log,
          ...(deps.alerts ? { alerts: deps.alerts } : {}),
        })
      : undefined;
  return { invoices, statements, receipts };
}

/** RCT-03: the published facts a receipt prints (tenancy, property-registry and residency through the receivables deps, identity). */
function receiptFactSources(deps: WorkerDeps): ReceiptFactSources {
  const auditDeps = { pool: deps.pool, kek: deps.kek, ids: deps.ids, clock: deps.clock };
  const tenancy = createTenancyQueries(new PgTenancyUnitOfWork(auditDeps));
  const parties = receivablesWorkerDeps(auditDeps).parties;
  const staff = createStaffNameQueries(new PgIdentityUnitOfWork(auditDeps));
  return {
    property: async (t, p) => {
      const brief = (await tenancy.getProperties(t, [p]))[0];
      if (!brief) return null;
      const a = brief.address;
      const addressLines = a
        ? [a.line1, a.line2 ?? '', `${a.city}, ${a.state} ${a.postalCode}`, a.country].filter(
            (l) => l.trim().length > 0,
          )
        : [];
      return { name: brief.name, timezone: brief.timezone, addressLines };
    },
    units: async (t, p, unitIds) => (await parties.units(t, p, unitIds)).map((u) => ({ id: u.id, code: u.code })),
    members: (t, p, memberIds) => parties.members(t, p, memberIds),
    primaryOccupants: (t, p, unitIds, asOf) => parties.primaryOccupants(t, p, unitIds, asOf),
    collectorNames: (t, userIds) => staff.displayNames(t, userIds),
  };
}

/** The identity port bound to the tenancy context's published queries (ADR-0005). */
function tenancyLookupOf(deps: WorkerDeps): TenancyLookup {
  const queries = createTenancyQueries(
    new PgTenancyUnitOfWork({ pool: deps.pool, kek: deps.kek, ids: deps.ids, clock: deps.clock }),
  );
  return {
    staffUserLimit: async (t) => (await queries.getPlanLimits(t))?.staffUsers ?? null,
    tenantSettings: (t) => queries.getTenantSettings(t),
    tenantName: async (t) => (await queries.getTenantBrief(t))?.legalName ?? null,
    existingPropertyIds: async (t, ids) =>
      ids.length ? (await queries.getProperties(t, ids)).filter((p) => p.status === 'active').map((p) => p.id) : [],
    properties: (t, ids) => queries.getProperties(t, ids),
    flagEnabled: async (t, key) => (await queries.getFlags(t))[key as never] === true,
  };
}

/** I6 slice 4: the settlement posts invoices only, never a receipt, so it issues no receipt token. */
function refusedTokens(): never {
  throw new Error('the booking settlement issues no receipt token');
}

/**
 * I7 slice 2 (COM-06, BR-COM-06, OQ-329, OQ-330, OQ-355): the communications settings ports of the worker. The WhatsApp consent
 * port is the recorded consent (rebound from NoRecordedConsent, as in the API); the usage meter is what slice 3's dispatcher
 * calls when a provider accepts an external message; the seeder backs the preference consumers.
 */
/**
 * R67 (T-n1; ADR-0004, ADR-0010 addendum): the ps_system pool of the cross-tenant platform jobs. Only development and test may
 * omit it (the runtime pool is used, where the definer functions are refused, so those jobs fail closed); anywhere else the worker
 * refuses to start rather than run them on the runtime role.
 */
export function platformPoolOf(deps: Pick<WorkerDeps, 'pool' | 'systemPool' | 'nodeEnv'>): Pool {
  if (deps.systemPool) return deps.systemPool;
  if (deps.nodeEnv === 'development' || deps.nodeEnv === 'test') return deps.pool;
  throw new Error('the worker needs its ps_system pool (DATABASE_SYSTEM_URL) outside development and test');
}

export function communicationsWorkerPorts(deps: WorkerDeps): {
  readonly consent: RecordedWhatsAppConsent;
  readonly usage: UsageService;
  readonly seeder: PreferenceSeeder;
  /** R15 (OQ-360): the one-shot preference backfill behind the communications.preferences-backfill job. */
  readonly backfill: PreferenceBackfill;
  /** I7 slice 3 (ADR-0018): intake, dispatch (and its sweep) and the daily usage check (R20 / OQ-365). */
  readonly intake: IntakeService;
  readonly dispatch: DispatchService;
  readonly usageCheck: UsageAlertCheck;
  /** I7 slice 4 (COM-07, ADR-0018): the provider-callback consumer's processor and the unmatched-callback check. */
  readonly callbacks: CallbackProcessor;
  readonly unmatchedCheck: UnmatchedCallbackCheck;
  /** R30 / OQ-381: the retention purge of provider callbacks (a platform job). */
  readonly callbackPurge: CallbackPurge;
  /** R32 m8: the 90-day retention purge of secret_message rows (a platform job on ps_system). */
  readonly secretMessagePurge: SecretMessagePurge;
  /** I7 slice 6 (COM-03): the dues reminder scheduler behind the communications.dues-reminders job. */
  readonly reminders: DuesReminderScheduler;
  /** I7 slice 7 (COM-04): the announcement fan-out (send-requested consumer) and the scheduler behind its tenant job. */
  readonly announcementFanOut: AnnouncementFanOut;
  readonly announcements: AnnouncementScheduler;
  /** I7 slice 7 fix (R50 M1): the upload purge behind its tenant job (only when an object store is bound). */
  readonly announcementUploadPurge: AnnouncementAttachmentPurge | undefined;
} {
  const tenancy = createTenancyQueries(
    new PgTenancyUnitOfWork({ pool: deps.pool, kek: deps.kek, ids: deps.ids, clock: deps.clock }),
  );
  const residency = createResidencyQueries(
    new PgResidencyUnitOfWork({ pool: deps.pool, kek: deps.kek, ids: deps.ids, clock: deps.clock }),
    deps.clock,
    {
      timezones: async (t, list) =>
        list.length === 0
          ? new Map()
          : new Map((await tenancy.getProperties(t, list)).map((b) => [b.id, b.timezone] as const)),
    },
  );
  const settings: CommunicationsSettingsDeps = {
    uow: new PgCommunicationsSettingsUnitOfWork({ pool: deps.pool, kek: deps.kek, ids: deps.ids, clock: deps.clock }),
    denials: { recordDenied: async () => undefined },
    ids: deps.ids,
    clock: deps.clock,
    properties: { facts: (t, p) => tenancy.getPropertyMessagingFacts(t, p) },
    modules: { isEnabled: (t, p) => tenancy.isModuleEnabled(t, p, 'communications') },
    plans: {
      enabledChannels: (t) => tenancy.getEnabledChannels(t),
      monthlyNotificationLimit: async (t) => (await tenancy.getPlanLimits(t))?.monthlyNotifications ?? null,
    },
    members: {
      memberIdForUser: (i) => residency.memberIdForUser(i),
      // R27 (OQ-374): the consent check reads the members of all users in one batched residency read.
      memberIdsForUsers: (i) => residency.memberIdsForUsers(i),
    },
    monitor: deps.sagaMonitor ?? { count: () => undefined, alert: () => undefined },
    // I7 slice 8 (COM-09, Q-12): the P1 flag com.quiet_hours through Tenancy's published flag query (read before a transaction).
    quietHoursFlag: { isOn: async (t) => (await tenancy.getFlags(t))[QUIET_HOURS_FLAG] === true },
  };
  const consent = new RecordedWhatsAppConsent(settings);
  const backfill = new PreferenceBackfill({
    uow: settings.uow,
    residency: { membersForPreferenceBackfill: (i) => residency.membersForPreferenceBackfill(i) },
  });
  const opsSettings = new PgCommunicationsOpsSettings(deps.pool);
  const platformPool = platformPoolOf(deps);
  const platformCallbacks = new PgUnmatchedCallbackStore(platformPool);
  // I7 slice 6 (COM-03, BR-COM-03): Receivables' published dues reads (its own transactions, never inside ours).
  const dues = createDuesReminderQueries(
    new PgReceivablesUnitOfWork({ pool: deps.pool, kek: deps.kek, ids: deps.ids, clock: deps.clock }),
  );
  const delivery = deliveryDepsOf(deps, { tenancy, residency, settings, consent, backfill, opsSettings, dues });
  // I7 slice 7 (COM-04, OQ-327, ADR-0018 m9): the audience through the published queries of property-registry, residency and
  // receivables, each in its own transaction (read between ours, never inside one).
  const auditDeps = { pool: deps.pool, kek: deps.kek, ids: deps.ids, clock: deps.clock };
  const registry = createPropertyRegistryQueries(new PgPropertyRegistryUnitOfWork(auditDeps));
  const residencyAudience = createResidencyAudienceQueries(new PgResidencyUnitOfWork(auditDeps), {
    timezones: async (t, list) =>
      list.length === 0
        ? new Map()
        : new Map((await tenancy.getProperties(t, list)).map((b) => [b.id, b.timezone] as const)),
  });
  const defaulters = createAnnouncementAudienceQueries(new PgReceivablesUnitOfWork(auditDeps));
  const announcementUow = new PgCommunicationsAnnouncementUnitOfWork(auditDeps);
  const usage = new UsageService(settings);
  // R48: a unit account's bill-to member is its primary occupant on the day, read through Residency (batched).
  const announcementAudience = {
    units: { getUnitFacts: (t: string, p: string) => registry.getUnitFacts(t, p, null) },
    members: residencyAudience,
    defaulters,
    occupants: {
      getPrimaryOccupants: (t: string, p: string, unitIds: readonly string[], asOf: Date) =>
        residency.getPrimaryOccupants(t, p, [...unitIds], asOf),
    },
  };
  const tenantProperties = {
    properties: async (t: string) =>
      (await tenancy.getProperties(t, null)).map((p) => ({ id: p.id, status: p.status, timezone: p.timezone })),
  };
  return {
    consent,
    usage,
    seeder: new PreferenceSeeder(settings),
    backfill,
    intake: new IntakeService(delivery),
    dispatch: new DispatchService(delivery),
    usageCheck: new UsageAlertCheck(settings),
    callbacks: new CallbackProcessor({
      uow: delivery.uow,
      ids: deps.ids,
      clock: deps.clock,
      monitor: settings.monitor,
    }),
    // R28 M1: re-match first (each tenant in its own transaction on ps_app), then alert what is still unmatched (ps_system).
    unmatchedCheck: new UnmatchedCallbackCheck({
      uow: delivery.uow,
      unmatched: platformCallbacks,
      settings: opsSettings,
      clock: deps.clock,
      monitor: settings.monitor,
    }),
    callbackPurge: new CallbackPurge({ unmatched: platformCallbacks, clock: deps.clock }),
    secretMessagePurge: new SecretMessagePurge({
      store: new PgSecretMessagePurgeStore(platformPool),
      clock: deps.clock,
    }),
    // I7 slice 6 (COM-03, ADR-0006, NFR-08): the tenant child enumerates its own properties through Tenancy's published query
    // (under that tenant, on ps_app) and runs each in its own RLS scope; Receivables is read between transactions.
    reminders: new DuesReminderScheduler({
      uow: new PgCommunicationsReminderUnitOfWork({ pool: deps.pool, kek: deps.kek, ids: deps.ids, clock: deps.clock }),
      ids: deps.ids,
      clock: deps.clock,
      properties: {
        properties: async (t) =>
          (await tenancy.getProperties(t, null)).map((p) => ({ id: p.id, status: p.status, timezone: p.timezone })),
      },
      dues: { openInvoicesDueOn: (t, p, d) => dues.openInvoicesDueOn(t, p, d) },
      monitor: settings.monitor,
      // R43 / OQ-403: a property whose communications module is disabled is skipped (Tenancy's published gate).
      modules: { isEnabled: (t, p) => tenancy.isModuleEnabled(t, p, 'communications') },
    }),
    // I7 slice 7 (COM-04, BR-COM-02, BR-COM-05): the fan-out decides each channel as intake does (preferences, consent, quiet
    // hours, contacts read through Residency between transactions) and writes resumable chunks keyed (announcement, member,
    // channel); the backfill gate defers it like intake.
    announcementFanOut: new AnnouncementFanOut({
      uow: announcementUow,
      ids: deps.ids,
      clock: deps.clock,
      properties: delivery.properties,
      plans: delivery.plans,
      directory: delivery.members,
      backfill: delivery.backfill,
      monitor: settings.monitor,
      audience: announcementAudience,
      // I7 slice 8 (COM-09, BR-COM-05): announcements respect the property's quiet hours like every other notice.
      ...(delivery.quietHoursFlag ? { quietHoursFlag: delivery.quietHoursFlag } : {}),
    }),
    // I7 slice 7 (COM-04, OQ-335, ADR-0006, NFR-08): the tenant child enumerates its own properties through Tenancy's published
    // query (under that tenant, on ps_app), skips archived ones and those with the module off, fires the due announcements
    // (catch-up included) and re-emits the trigger of a stopped fan-out, each property in its own RLS scope.
    // R47 (OQ-417, OQ-434, OQ-435): when one falls due the plan (the month it fires in) and the audience are checked again.
    announcements: new AnnouncementScheduler({
      uow: announcementUow,
      clock: deps.clock,
      properties: tenantProperties,
      modules: { isEnabled: (t, p) => tenancy.isModuleEnabled(t, p, 'communications') },
      monitor: settings.monitor,
      quota: usage,
      audience: announcementAudience,
    }),
    // R50 M1 (OQ-422): the hourly purge of uploads never confirmed within 24 hours (rows expired first, then the objects).
    announcementUploadPurge: deps.announcementObjects
      ? new AnnouncementAttachmentPurge({
          uow: announcementUow,
          clock: deps.clock,
          properties: tenantProperties,
          storage: deps.announcementObjects,
          monitor: settings.monitor,
        })
      : undefined,
  };
}

/** The web origin of deep links when a composition names none (the configured default, env.ts WEB_BASE_URL). */
const DEFAULT_WEB_BASE_URL = 'http://localhost:3001';

/**
 * I7 slice 3 (COM-01, COM-05, OQ-332, ADR-0018 m9): the ports of intake and dispatch, bound to the published queries of tenancy,
 * residency, identity, receivables, bookings and property-registry (read before or between transactions, never inside one).
 */
function deliveryDepsOf(
  deps: WorkerDeps,
  c: {
    readonly tenancy: ReturnType<typeof createTenancyQueries>;
    readonly residency: ReturnType<typeof createResidencyQueries>;
    readonly settings: CommunicationsSettingsDeps;
    readonly consent: RecordedWhatsAppConsent;
    readonly backfill: PreferenceBackfill;
    readonly opsSettings: PgCommunicationsOpsSettings;
    readonly dues: DuesReminderQueries;
  },
): DeliveryDeps {
  const auditDeps = { pool: deps.pool, kek: deps.kek, ids: deps.ids, clock: deps.clock };
  const identityUow = new PgIdentityUnitOfWork(auditDeps);
  const receivableNotices = createNoticeDisplayQueries(new PgReceivablesUnitOfWork(auditDeps));
  const bookingNotices = createBookingNoticeDisplayQueries(new PgBookingsUnitOfWork(auditDeps));
  const parties = receivablesWorkerDeps(auditDeps).parties;
  const q = deps.deliveryQueries ?? {};
  return {
    uow: new PgCommunicationsDeliveryUnitOfWork(auditDeps),
    ids: deps.ids,
    clock: deps.clock,
    jitter: deps.jitter ?? Math.random,
    properties: q.properties ?? c.settings.properties,
    plans: q.plans ?? c.settings.plans,
    members: q.members ?? { getMembers: (t, p, list) => c.residency.getMembers(t, p, list) },
    userContacts: q.userContacts ?? createUserContactQueries(identityUow),
    staffNames: q.staffNames ?? createStaffNameQueries(identityUow),
    staff: q.staff ?? createStaffRecipientQueries(identityUow),
    consent: q.consent ?? c.consent,
    display: q.display ?? {
      invoices: (t, p, i) => receivableNotices.invoices(t, p, i),
      receipts: (t, p, i) => receivableNotices.receipts(t, p, i),
      payments: (t, p, i) => receivableNotices.payments(t, p, i),
      bookings: (t, p, i) => bookingNotices.bookings(t, p, i),
      unitCodes: async (t, p, unitIds) =>
        new Map((await parties.units(t, p, unitIds)).map((u) => [u.id, u.code] as const)),
      tenantName: async (t) => (await c.tenancy.getTenantBrief(t))?.legalName ?? null,
    },
    email: deps.messaging?.email ?? new NotConfiguredEmailChannel(),
    whatsapp: deps.messaging?.whatsapp ?? new NotConfiguredWhatsAppChannel(),
    // R25 M4: intake reads only the marker; a missing marker asks for the tenant's backfill job (one per tenant) and defers.
    backfill: {
      isDone: (t) => c.backfill.isDone(t),
      schedule: async (t) => {
        if (!deps.backfillQueue) {
          await c.backfill.run(t);
          return;
        }
        // R26 (OQ-371): a failed backfill job keeps its id (dead letter); the queue replaces it so the backfill runs again.
        await deps.backfillQueue.addReplacingFailed(
          PREFERENCE_BACKFILL_JOB,
          { slot: deps.clock.now().toISOString(), tenantId: t },
          backfillJobIdOf(t),
          { attempts: 5 },
        );
      },
    },
    monitor: c.settings.monitor,
    // I7 slice 5 (OQ-322): the receipt PDF an email of a receipt notice attaches, read through Receivables by UUID key.
    ...(q.receiptAttachments
      ? { receiptAttachments: q.receiptAttachments }
      : deps.invoicePdf
        ? {
            receiptAttachments: new ReceiptAttachmentQuery({
              uow: new PgReceivablesUnitOfWork(auditDeps),
              objects: deps.invoicePdf.objects,
            }),
          }
        : {}),
    webBaseUrl: deps.webBaseUrl ?? DEFAULT_WEB_BASE_URL,
    // R26 (OQ-371): the stored backfill-wait alert threshold.
    opsSettings: c.opsSettings,
    // OQ-384 (R35): the backfill-wait alert window shared across workers (one row per tenant and window).
    alertWindows: new PgSharedAlertWindows(deps.pool),
    // I7 slice 6 (BR-COM-03): a dues reminder is re-checked at send time through Receivables' published settlement state.
    invoiceStatus: q.invoiceStatus ?? { forInvoices: (t, p, i) => c.dues.forInvoices(t, p, i) },
    // I7 slice 7 (COM-04): the announcement title of an announcement notice (a fact read on render, never stored with it).
    announcementTitles: createAnnouncementTitleQuery(new PgCommunicationsAnnouncementUnitOfWork(auditDeps)),
    // I7 slice 8 (COM-09, ADR-0018 Addendum G): the flag for intake's hold, dispatch's send-time re-check and the sweep's release.
    ...(c.settings.quietHoursFlag ? { quietHoursFlag: c.settings.quietHoursFlag } : {}),
  };
}

/**
 * I7 slice 5 (OQ-331, OQ-343, ADR-0005 addendum A): the member invitation sender of the worker. An email invitation goes through
 * Communications' SecretMessageCommand (the invitation is the issuance; untracked; the destination as a keyed HMAC derived from
 * the pepper under the same label as the API's); a mobile invitation is never sent by WhatsApp (Q-08) and goes to `inPerson`. A
 * failure throws, so the member-invitation job is retried with the same invitation (its token is derived from the event).
 */
export function secretMessageInvitationSender(
  deps: WorkerDeps,
  o: {
    readonly tenantName?: (tenantId: string) => Promise<string | null>;
    readonly inPerson?: InvitationSender;
  } = {},
): InvitationSender {
  const tenancy = createTenancyQueries(
    new PgTenancyUnitOfWork({ pool: deps.pool, kek: deps.kek, ids: deps.ids, clock: deps.clock }),
  );
  const monitor = deps.sagaMonitor ?? { count: () => undefined, alert: () => undefined };
  const key = deps.destinationKey ?? { key: destinationHmacKey(deps.pepper), version: 1 };
  const secrets = new SecretMessageService({
    uow: new PgSecretMessageUnitOfWork(deps.pool, { hmacKeyVersion: key.version }),
    ids: deps.ids,
    clock: deps.clock,
    email: deps.messaging?.email ?? new NotConfiguredEmailChannel(),
    hasher: new HmacDestinationHasher(key.key),
    monitor,
    webBaseUrl: deps.webBaseUrl ?? DEFAULT_WEB_BASE_URL,
    tenantNames: {
      tenantName: o.tenantName ?? (async (t) => (await tenancy.getTenantBrief(t))?.legalName ?? null),
    },
  });
  return new SecretMessageInvitationSender({
    secrets,
    inPerson: o.inPerson ?? new FakeInvitationSender(),
    monitor,
    onFailure: 'throw',
  });
}

/**
 * OQ-343: the development and test destination HMAC key (version 1), derived from the OTP pepper under the label
 * infrastructure-communications defines once (R32 m7); production binds the dedicated key (resolveDestinationHmacKey in main).
 */
export function destinationHmacKey(pepper: string): Buffer {
  return createHmac('sha256', pepper).update(SECRET_DESTINATION_HMAC_LABEL).digest();
}
