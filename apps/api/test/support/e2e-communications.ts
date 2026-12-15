import { createBookingNoticeDisplayQueries } from '@propsquare/application-bookings';
import {
  createAnnouncementTitleQuery,
  DispatchService,
  InAppCentreService,
  IntakeService,
  type DeliveryDeps,
  type InAppItemView,
} from '@propsquare/application-communications';
import {
  createStaffNameQueries,
  createStaffRecipientQueries,
  createUserContactQueries,
} from '@propsquare/application-identity';
import { createDuesReminderQueries, createNoticeDisplayQueries } from '@propsquare/application-receivables';
import { parseNotificationRequestedLeniently } from '@propsquare/contracts';
import { PgBookingsUnitOfWork } from '@propsquare/infrastructure-bookings';
import {
  FakeEmailChannel,
  FakeWhatsAppChannel,
  PgCommunicationsAnnouncementUnitOfWork,
  PgCommunicationsDeliveryUnitOfWork,
} from '@propsquare/infrastructure-communications';
import { PgIdentityUnitOfWork } from '@propsquare/infrastructure-identity';
import { PgReceivablesUnitOfWork } from '@propsquare/infrastructure-receivables';
import { UuidV7Generator } from '@propsquare/platform';
import type { Harness } from './harness';
import { sql } from './receivables-s2';

const ids = new UuidV7Generator();
const kek = Buffer.alloc(32, 7);

export interface Delivered {
  readonly tenantId: string;
  readonly channel: string;
  readonly templateKey: string;
  readonly status: string;
  readonly data: Record<string, unknown>;
}

/**
 * I7 slice 3 (COM-01, ADR-0018): the Communications steps of the worker for the API journeys, as e2e-worker.ts does for the
 * receivables steps: every unhandled `notification.requested.v1` of the bookings and receivables outboxes goes through intake
 * (preferences, plan channels, contacts read through the published queries of the API composition), and every queued message
 * through dispatch to the fake email and WhatsApp providers. `deliveries` reads what was decided: each external message (with
 * its status) and each in-app item, with the request's data (ids only).
 */
export function communicationsPipeline(
  h: Harness,
  /** I7 slice 5 (OQ-322): the receipt PDF read the email of a receipt notice attaches (none: no attachment, as before). */
  opts: { readonly receiptAttachments?: DeliveryDeps['receiptAttachments'] } = {},
) {
  const s = h.built.services;
  const audit = { pool: h.built.pool, kek, ids, clock: h.clock };
  const identity = new PgIdentityUnitOfWork(audit);
  const receivableNotices = createNoticeDisplayQueries(new PgReceivablesUnitOfWork(audit));
  const dues = createDuesReminderQueries(new PgReceivablesUnitOfWork(audit));
  const bookingNotices = createBookingNoticeDisplayQueries(new PgBookingsUnitOfWork(audit));
  const email = new FakeEmailChannel();
  const whatsapp = new FakeWhatsAppChannel();
  const deps: DeliveryDeps = {
    uow: new PgCommunicationsDeliveryUnitOfWork(audit),
    ids,
    clock: h.clock,
    jitter: () => 0,
    properties: { facts: (t, p) => s.tenancyQueries.getPropertyMessagingFacts(t, p) },
    plans: {
      enabledChannels: (t) => s.tenancyQueries.getEnabledChannels(t),
      monthlyNotificationLimit: async (t) => (await s.tenancyQueries.getPlanLimits(t))?.monthlyNotifications ?? null,
    },
    members: { getMembers: (t, p, list) => s.residencyQueries.getMembers(t, p, list) },
    userContacts: createUserContactQueries(identity),
    staffNames: createStaffNameQueries(identity),
    staff: createStaffRecipientQueries(identity),
    // The journeys grant no WhatsApp consent (OQ-330: WhatsApp is off until granted).
    consent: { hasConsent: async () => false, consentedUsers: async () => new Set<string>() },
    display: {
      invoices: (t, p, i) => receivableNotices.invoices(t, p, i),
      receipts: (t, p, i) => receivableNotices.receipts(t, p, i),
      payments: (t, p, i) => receivableNotices.payments(t, p, i),
      bookings: (t, p, i) => bookingNotices.bookings(t, p, i),
      unitCodes: async (t, p, unitIds) =>
        new Map((await s.registryQueries.getUnitFacts(t, p, [...unitIds])).map((u) => [u.id, u.code] as const)),
      tenantName: async (t) => (await s.tenancyQueries.getTenantBrief(t))?.legalName ?? null,
    },
    email,
    whatsapp,
    // R15 / R25 M4: members created in these journeys have no stored preferences; the tenant counts as backfilled (the defaults
    // apply). The deferral on a missing marker is proven in the worker suite.
    backfill: { isDone: async () => true, schedule: async () => undefined },
    monitor: { count: () => undefined, alert: () => undefined },
    // R44 m3: required; Receivables' published state read, as the worker binds it.
    invoiceStatus: { forInvoices: (t, p, list) => dues.forInvoices(t, p, list) },
    // I7 slice 9 (COM-04): the announcement title an announcement notice renders, as the worker binds it.
    announcementTitles: createAnnouncementTitleQuery(new PgCommunicationsAnnouncementUnitOfWork(audit)),
    webBaseUrl: 'http://localhost:3001',
    ...(opts.receiptAttachments ? { receiptAttachments: opts.receiptAttachments } : {}),
  };
  const intake = new IntakeService(deps);
  // R25 M1: the in-app centre as a member reads it (titles and bodies rendered on read); the caller is a stand-in user whose
  // member is the one asked for (the journeys' members are imported without users).
  const centreFor = (memberId: string) =>
    new InAppCentreService({
      uow: deps.uow,
      denials: { recordDenied: async () => undefined },
      clock: h.clock,
      modules: { isEnabled: async () => true },
      properties: deps.properties,
      members: { ...deps.members, memberIdForUser: async () => memberId },
      staffNames: deps.staffNames,
      display: deps.display,
      webBaseUrl: deps.webBaseUrl,
    });
  const dispatch = new DispatchService(deps);
  const seen = new Set<string>();
  type Row = {
    id: string;
    tenant_id: string;
    property_id: string | null;
    type: string;
    payload: Record<string, unknown>;
  };

  return {
    email,
    whatsapp,
    /** I7 slice 5: the intake and dispatch services of this pipeline (the plan-limit notice is asked of intake directly). */
    intake,
    dispatch,
    /** Runs intake on every unhandled request of the tenant, then dispatch on every unhandled queued message. */
    async run(tenantId: string): Promise<void> {
      for (const schema of ['bookings', 'receivables'] as const) {
        const rows = await sql<Row>(
          h,
          `SELECT id, tenant_id, property_id, type, payload FROM ${schema}.outbox_event
            WHERE tenant_id = $1 AND type = $2 ORDER BY occurred_at, id`,
          [tenantId, `${schema}.notification.requested.v1`],
        );
        for (const r of rows) {
          if (seen.has(r.id)) continue;
          seen.add(r.id);
          const parsed = parseNotificationRequestedLeniently(r.payload);
          if (!parsed.success) throw new Error(`malformed request ${r.id}`);
          await intake.handle({
            eventId: r.id,
            eventType: r.type,
            tenantId: r.tenant_id,
            propertyId: r.property_id,
            request: { ...parsed.data },
          });
        }
      }
      const queued = await sql<Row>(
        h,
        `SELECT id, tenant_id, property_id, type, payload FROM communications.outbox_event
          WHERE tenant_id = $1 AND type = 'communications.message.queued.v1' ORDER BY occurred_at, id`,
        [tenantId],
      );
      for (const r of queued) {
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        await dispatch.dispatch({
          tenantId: r.tenant_id,
          propertyId: r.property_id,
          messageId: String(r.payload.messageId),
        });
      }
    },
    /** The in-app items of a member as the centre renders them (every page). */
    async inAppOf(tenantId: string, propertyId: string, memberId: string): Promise<InAppItemView[]> {
      const actor = {
        userId: ids.next(),
        sessionId: ids.next(),
        isPlatformAdmin: false,
        activeTenantId: tenantId,
        activePropertyId: propertyId,
        grants: [{ role: 'CONSUMER', tenantId, propertyId }],
      } as unknown as Parameters<InAppCentreService['list']>[0];
      const meta = { requestId: ids.next() } as unknown as Parameters<InAppCentreService['list']>[2];
      const out: InAppItemView[] = [];
      let cursor: string | undefined;
      do {
        const page = await centreFor(memberId).list(actor, { limit: 50, cursor }, meta);
        if (!page.ok) throw new Error(`in-app list: ${page.error.code}`);
        out.push(...page.value.items);
        cursor = page.value.nextCursor ?? undefined;
      } while (cursor);
      return out;
    },
    /**
     * R25 M1: per distinct member billed in `propertyId` for `templateKey`: the email messages sent and the in-app items with a
     * title, as Communications decided and rendered them (E2E-02 notify).
     */
    async perMember(
      tenantId: string,
      propertyId: string,
      templateKey: string,
    ): Promise<Array<{ memberId: string; emailsSent: number; inAppTitled: number; inApp: number }>> {
      const members = await sql<{ id: string }>(
        h,
        `SELECT DISTINCT recipient_id::text AS id FROM communications.notification n
           JOIN LATERAL (SELECT substr(n.recipient_key, 8)::uuid AS recipient_id) r ON true
          WHERE n.tenant_id = $1 AND n.property_id = $2 AND n.template_key = $3 AND n.recipient_key LIKE 'member:%'`,
        [tenantId, propertyId, templateKey],
      );
      const emails = await sql<{ id: string; n: string }>(
        h,
        `SELECT recipient_id::text AS id, count(*)::text AS n FROM communications.message
          WHERE tenant_id = $1 AND property_id = $2 AND template_key = $3 AND channel = 'email' AND status = 'sent'
            AND recipient_kind = 'member'
          GROUP BY recipient_id`,
        [tenantId, propertyId, templateKey],
      );
      const sent = new Map(emails.map((e) => [e.id, Number(e.n)] as const));
      const out = [];
      for (const m of members) {
        const items = (await this.inAppOf(tenantId, propertyId, m.id)).filter((i) => i.templateKey === templateKey);
        out.push({
          memberId: m.id,
          emailsSent: sent.get(m.id) ?? 0,
          inApp: items.length,
          inAppTitled: items.filter((i) => i.title !== null && i.title.length > 0).length,
        });
      }
      return out;
    },
    /** Every external message (with its status) and in-app item of the tenant, with the request data (ids only). */
    async deliveries(tenantId: string): Promise<Delivered[]> {
      const rows = await sql<{ channel: string; template_key: string; status: string; data: Record<string, unknown> }>(
        h,
        `SELECT m.channel, m.template_key, m.status, n.data
           FROM communications.message m JOIN communications.notification n ON n.id = m.notification_id
          WHERE m.tenant_id = $1
         UNION ALL
         SELECT 'in_app', i.template_key, 'delivered', n.data
           FROM communications.in_app_item i JOIN communications.notification n ON n.id = i.notification_id
          WHERE i.tenant_id = $1`,
        [tenantId],
      );
      return rows.map((r) => ({
        tenantId,
        channel: r.channel,
        templateKey: r.template_key,
        status: r.status,
        data: r.data,
      }));
    },
  };
}

/** A notice as Communications decided it: one per recipient of a request (ids and keys only). */
export interface DecidedNotice {
  readonly templateKey: string;
  readonly memberId: string | null;
  readonly data: Record<string, unknown>;
}

/**
 * R25 M1 (A15 bridge removed): the notices a journey's producers requested after this log was created, as the real intake decided
 * them. `sync()` runs the Communications pipeline (intake and dispatch to the fake providers) for every tenant with a new
 * request in `schema`'s outbox, then refills `notices` from `communications.notification` for those requests, in order. Requests
 * written before the log existed are not part of it (the floor is a UUID v7 taken at creation; outbox ids are UUID v7 too).
 */
export function decidedNotices(h: Harness, schema: 'bookings' | 'receivables' = 'bookings') {
  const floor = ids.next();
  const pipeline = communicationsPipeline(h);
  const notices: DecidedNotice[] = [];
  return {
    notices,
    pipeline,
    async sync(): Promise<DecidedNotice[]> {
      const requests = await sql<{ tenant_id: string; key: string }>(
        h,
        `SELECT tenant_id, payload->>'idempotencyKey' AS key FROM ${schema}.outbox_event
          WHERE type = $1 AND id > $2::uuid ORDER BY occurred_at, id`,
        [`${schema}.notification.requested.v1`, floor],
      );
      for (const t of new Set(requests.map((r) => r.tenant_id))) await pipeline.run(t);
      const rows =
        requests.length === 0
          ? []
          : await sql<{ template_key: string; recipient_key: string; data: Record<string, unknown> }>(
              h,
              `SELECT n.template_key, n.recipient_key, n.data
                 FROM communications.notification n
                 JOIN unnest($1::uuid[], $2::text[]) AS r(tenant_id, key)
                   ON n.tenant_id = r.tenant_id AND n.source_event_id = r.key
                ORDER BY n.created_at, n.id`,
              [requests.map((r) => r.tenant_id), requests.map((r) => r.key)],
            );
      notices.splice(
        0,
        notices.length,
        ...rows.map((r) => ({
          templateKey: r.template_key,
          memberId: r.recipient_key.startsWith('member:') ? r.recipient_key.slice('member:'.length) : null,
          data: r.data,
        })),
      );
      return notices;
    },
  };
}
