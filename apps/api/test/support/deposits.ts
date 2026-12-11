import { recordingRequests } from './notice-requests';
import { BookingPaymentDecider, BookingScheduledJobs } from '@propsquare/application-bookings';
import { DepositReleaseNotReady, DepositReleases, type ReceivablesDeps } from '@propsquare/application-receivables';
import { PgBookingsUnitOfWork, TenantTxBookingJobsUnitOfWork } from '@propsquare/infrastructure-bookings';
import { PgReceivablesUnitOfWork } from '@propsquare/infrastructure-receivables';
import { UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import type { Harness } from './harness';

/** The audit key the API uses in tests (DEV_KEK in the composition root), so consumer audit rows decrypt there. */
const KEK = Buffer.alloc(32, 7);

/**
 * I6 slice 8 (BKG-12, BKG-10, OQ-220, OQ-225): the API process consumes no events; the worker does. Tests drive the deposit
 * consumers as the worker would, with the worker's adapters: Receivables' `DepositReleases` on every
 * `bookings.deposit.released.v1` row, Bookings' "deposit released" notice on every `receivables.booking-refund.credited.v1` row
 * and its "deposit forfeited" notice on every `bookings.deposit.released.v1` row. All are idempotent on their inboxes, so every row
 * is delivered again on each pass. A release that arrives before its booking charge was settled throws `DepositReleaseNotReady`
 * (the queue retries it); it is counted here and delivered again on the next pass. The flag-off sweep runs as the scheduler's
 * tenant child would (ps_app, the tenant's RLS transaction, the injected time).
 */
export function depositConsumers(h: Harness) {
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
  const releases = new DepositReleases(deps);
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

  /** One delivery of every deposit decision to Receivables; the outcomes and how many were not ready (retried). */
  async function deliverReleases(opts: { shuffle?: boolean } = {}) {
    const list = await rows('bookings', 'bookings.deposit.released.v1');
    if (opts.shuffle) list.reverse();
    const outcomes: string[] = [];
    let retried = 0;
    for (const r of list) {
      try {
        outcomes.push(
          await releases.handle({
            eventId: r.id,
            tenantId: r.tenant_id,
            propertyId: r.property_id,
            payload: r.payload,
          }),
        );
      } catch (e) {
        if (!(e instanceof DepositReleaseNotReady)) throw e;
        retried += 1;
      }
    }
    return { outcomes, retried };
  }

  /** One delivery of the notices: credited.v1 (origin deposit_release) and the forfeitures. */
  async function deliverNotices() {
    for (const r of await rows('receivables', 'receivables.booking-refund.credited.v1'))
      await decider.notifyDepositReleased({
        eventId: r.id,
        tenantId: r.tenant_id,
        propertyId: r.property_id,
        payload: r.payload as never,
      });
    for (const r of await rows('bookings', 'bookings.deposit.released.v1'))
      await decider.notifyDepositForfeited({
        eventId: r.id,
        tenantId: r.tenant_id,
        propertyId: r.property_id,
        payload: r.payload as never,
      });
  }

  /** The flag-off sweep of one tenant at `at` (the scheduler's tenant child), with the flag reader the worker binds. */
  async function sweep(tenantId: string, at: Date, flagOn?: () => Promise<boolean>) {
    return withTenantTransaction(h.db.appPool, { tenantId }, (tx) =>
      new BookingScheduledJobs({
        uow: new TenantTxBookingJobsUnitOfWork(tx, { kek: KEK, ids, clock: { now: () => at } }),
        clock: { now: () => at },
        ids,
        batchSize: 500,
        flags: {
          isEnabled: async (t, key) =>
            flagOn
              ? flagOn()
              : (await tenancy.getFlags(t))[key as keyof Awaited<ReturnType<typeof tenancy.getFlags>>] === true,
        },
      }).releaseEndedDepositBatch(tenantId),
    );
  }

  return { releases, decider, notices, deliverReleases, deliverNotices, sweep };
}
