// Composition root of the worker: the only place where the residency and identity consumers are bound to their adapters (CLAUDE.md §4).
import {
  createStaffNameQueries,
  MemberInvitationRequest,
  JoinApprovalGrant,
  type InvitationSender,
  type TenancyLookup,
} from '@propsquare/application-identity';
import {
  InvitationLinker,
  MemberInvitationCorrelator,
  createResidencyQueries,
} from '@propsquare/application-residency';
import { createTenancyQueries } from '@propsquare/application-tenancy';
import {
  PreferenceBackfill,
  PreferenceSeeder,
  RecordedWhatsAppConsent,
  UsageService,
  type CommunicationsSettingsDeps,
} from '@propsquare/application-communications';
import { PgCommunicationsSettingsUnitOfWork } from '@propsquare/infrastructure-communications';
import { HmacSecretHasher, PgIdentityUnitOfWork } from '@propsquare/infrastructure-identity';
import { PgBookingsUnitOfWork } from '@propsquare/infrastructure-bookings';
import { PgResidencyUnitOfWork } from '@propsquare/infrastructure-residency';
import { PgTenancyUnitOfWork } from '@propsquare/infrastructure-tenancy';
import {
  BookingRefunds,
  BookingSettlement,
  DepositReleases,
  DEFAULT_SIGNED_LINK_SECONDS,
  InvoiceDocumentService,
  InvoiceRunPoster,
  ReceiptDocumentService,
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
import type { NotificationPort } from '@propsquare/application-kernel';
import type { Pool } from '@propsquare/platform';
import type { Clock, IdGenerator } from '@propsquare/shared-kernel';
import { BookingNotifier, BookingPaymentDecider } from '@propsquare/application-bookings';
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

export interface WorkerDeps {
  /** Runtime role (ps_app, RLS enforced): consumers write their own context under the tenant of the event. */
  readonly pool: Pool;
  /** Key-encryption key for audit PII (ADR-0014); the audit rows written by a consumer are encrypted like the API's. */
  readonly kek: Buffer;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  /**
   * Pepper of the invitation token derivation (M6). It must be identical on every worker and API instance, since
   * the token of a retried request is derived again and must hash to the stored value (AUTH_OTP_PEPPER).
   */
  readonly pepper: string;
  /** Delivery of invitation tokens. Production binds the messaging adapter. */
  readonly invitationSender: InvitationSender;
  /** Tenancy facts for invitations. Omitted in production (read from the tenancy context); tests may fake the port. */
  readonly tenancy?: TenancyLookup;
  /**
   * OQ-12 notification port. Bound to the fake adapter until I7; the reminder dispatcher (I3 slice 5) and any consumer
   * that notifies sends through it, never through a channel SDK.
   */
  readonly notifications: NotificationPort;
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
  const bookingNotifier = new BookingNotifier({ uow: bookingsUow, notifications: deps.notifications });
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
  // BKG-10: member notifications for the bookings events (ADR-0006 inbox; channels bind in I7).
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
    notifications: deps.notifications,
    contacts: receivablesParties,
    clock: deps.clock,
    // I5 slice 6 (RCT-05, OQ-108): the plan's channels (tenancy's published query).
    channels: { enabled: (t) => receivablesTenancy.getEnabledChannels(t) },
  });
  dispatcher.register(new InvoicePostedNotificationHandler(receivablesNotifier));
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
      notifications: deps.notifications,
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
  for (const handler of preferenceHandlers(communicationsWorkerPorts(deps).seeder)) dispatcher.register(handler);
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
export function communicationsWorkerPorts(deps: WorkerDeps): {
  readonly consent: RecordedWhatsAppConsent;
  readonly usage: UsageService;
  readonly seeder: PreferenceSeeder;
  /** R15 (OQ-360): the one-shot preference backfill behind the communications.preferences-backfill job. */
  readonly backfill: PreferenceBackfill;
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
    members: { memberIdForUser: (i) => residency.memberIdForUser(i) },
    monitor: deps.sagaMonitor ?? { count: () => undefined, alert: () => undefined },
  };
  return {
    consent: new RecordedWhatsAppConsent(settings),
    usage: new UsageService(settings),
    seeder: new PreferenceSeeder(settings),
    backfill: new PreferenceBackfill({
      uow: settings.uow,
      residency: { membersForPreferenceBackfill: (i) => residency.membersForPreferenceBackfill(i) },
    }),
  };
}
