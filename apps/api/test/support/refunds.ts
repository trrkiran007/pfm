import { recordingRequests } from './notice-requests';
import { BookingPaymentDecider } from '@propsquare/application-bookings';
import { BookingRefundNotReady, BookingRefunds, type ReceivablesDeps } from '@propsquare/application-receivables';
import { PgBookingsUnitOfWork } from '@propsquare/infrastructure-bookings';
import { PgReceivablesUnitOfWork } from '@propsquare/infrastructure-receivables';
import { UuidV7Generator } from '@propsquare/platform';
import type { Harness } from './harness';

/** The audit key the API uses in tests (DEV_KEK in the composition root), so consumer audit rows decrypt there. */
const KEK = Buffer.alloc(32, 7);

/**
 * I6 slice 5 (BR-BKG-05, OQ-210, BKG-10): the API process consumes no events; the worker does. Tests drive the two refund consumers
 * as the worker would, with the worker's adapters: Receivables' `BookingRefunds` on every `bookings.booking.refund-due.v1` row,
 * and Bookings' "refund credited" notice on every `receivables.booking-refund.credited.v1` row. Both are idempotent on their
 * inboxes, so every row is delivered again on each pass. A refund that arrives before its confirmation's settlement throws
 * `BookingRefundNotReady` (the queue retries it); it is counted here and delivered again on the next pass.
 */
export function refundConsumers(h: Harness) {
  const ids = new UuidV7Generator();
  const notices: { templateKey: string; memberId: string | null; data: unknown }[] = [];
  const tenancy = h.built.services.tenancyQueries;
  const deps = {
    uow: new PgReceivablesUnitOfWork({ pool: h.built.pool, kek: KEK, ids, clock: h.clock }),
    ids,
    clock: h.clock,
    properties: {
      find: async (t: string, p: string) => {
        const brief = (await tenancy.getProperties(t, [p]))[0];
        return brief ? { timezone: brief.timezone, archived: brief.status === 'archived', name: brief.name } : null;
      },
    },
  } as unknown as ReceivablesDeps;
  const refunds = new BookingRefunds(deps);
  const decider = new BookingPaymentDecider({
    // I7 slice 3 (OQ-342): the decider writes notice requests into the bookings outbox; the probe records each request.
    uow: recordingRequests(new PgBookingsUnitOfWork({ pool: h.built.pool, kek: KEK, ids, clock: h.clock }), (m) => {
      notices.push({
        templateKey: m.templateKey,
        memberId: 'memberId' in m.recipient ? m.recipient.memberId : null,
        data: m.data,
      });
    }),
    ids,
    clock: h.clock,
  });

  const rows = async (schema: 'receivables' | 'bookings', type: string) =>
    (
      await h.db.superPool.query<{
        id: string;
        tenant_id: string;
        property_id: string | null;
        payload: Record<string, unknown>;
      }>(
        `SELECT id, tenant_id, property_id, payload FROM ${schema}.outbox_event WHERE type = $1 ORDER BY occurred_at, id`,
        [type],
      )
    ).rows;

  /** One delivery of every refund-due event to Receivables; answers the outcomes and how many were not ready (retried). */
  async function deliverRefunds(opts: { shuffle?: boolean } = {}) {
    const list = await rows('bookings', 'bookings.booking.refund-due.v1');
    if (opts.shuffle) list.reverse();
    const outcomes: string[] = [];
    let retried = 0;
    for (const r of list) {
      try {
        outcomes.push(
          await refunds.handle({ eventId: r.id, tenantId: r.tenant_id, propertyId: r.property_id, payload: r.payload }),
        );
      } catch (e) {
        if (!(e instanceof BookingRefundNotReady)) throw e;
        retried += 1;
      }
    }
    return { outcomes, retried };
  }

  /** One delivery of every credited event to the Bookings notice. */
  async function deliverCredited() {
    for (const r of await rows('receivables', 'receivables.booking-refund.credited.v1'))
      await decider.notifyRefundCredited({
        eventId: r.id,
        tenantId: r.tenant_id,
        propertyId: r.property_id,
        payload: r.payload as never,
      });
  }

  return { refunds, decider, notices, deliverRefunds, deliverCredited };
}
