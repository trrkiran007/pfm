import { createBookingNoticeDisplayQueries } from '@propsquare/application-bookings';
import { DispatchService, IntakeService, type DeliveryDeps } from '@propsquare/application-communications';
import {
  createStaffNameQueries,
  createStaffRecipientQueries,
  createUserContactQueries,
} from '@propsquare/application-identity';
import { createNoticeDisplayQueries } from '@propsquare/application-receivables';
import { parseNotificationRequestedLeniently } from '@propsquare/contracts';
import { PgBookingsUnitOfWork } from '@propsquare/infrastructure-bookings';
import {
  FakeEmailChannel,
  FakeWhatsAppChannel,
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
export function communicationsPipeline(h: Harness) {
  const s = h.built.services;
  const audit = { pool: h.built.pool, kek, ids, clock: h.clock };
  const identity = new PgIdentityUnitOfWork(audit);
  const receivableNotices = createNoticeDisplayQueries(new PgReceivablesUnitOfWork(audit));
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
    consent: { hasConsent: async () => false },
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
    // R15: members created in these journeys have no stored preferences; the defaults apply.
    backfill: { run: async () => undefined },
    monitor: { count: () => undefined, alert: () => undefined },
    webBaseUrl: 'http://localhost:3001',
  };
  const intake = new IntakeService(deps);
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
