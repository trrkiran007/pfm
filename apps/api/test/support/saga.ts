import { decidedNotices, type DecidedNotice } from './e2e-communications';
import { BookingPaymentDecider } from '@propsquare/application-bookings';
import { BookingSettlement, type ReceivablesDeps } from '@propsquare/application-receivables';
import { PgBookingsUnitOfWork } from '@propsquare/infrastructure-bookings';
import { PgReceivablesUnitOfWork } from '@propsquare/infrastructure-receivables';
import { UuidV7Generator } from '@propsquare/platform';
import { expect } from 'vitest';
import type { Harness } from './harness';

/** The audit key the API uses in tests (DEV_KEK in the composition root), so consumer audit rows decrypt there. */
const KEK = Buffer.alloc(32, 7);

/** What the saga consumers did, for assertions (ids and codes only). */
export interface SagaProbe {
  /** R25 M1: the notices the real intake decided for the requests of this probe's consumers (synced after each delivery). */
  readonly notices: DecidedNotice[];
  readonly counts: { metric: string; attrs: Readonly<Record<string, string>> }[];
  readonly alerts: { name: string; attrs: Readonly<Record<string, string>> }[];
}

/**
 * I6 slice 4 (ADR-0006 steps 4 to 6): the API process relays and consumes no events; the worker does. Tests drive the two saga
 * consumers as the worker would, with the worker's adapters: Bookings' `BookingPaymentDecider` on every
 * `receivables.payment.succeeded.v1` and `receivables.payment.reversed.v1` row, and Receivables' `BookingSettlement` on the
 * Bookings decisions. Both are idempotent on their inboxes, so every row is delivered again on each pass and a pass that
 * changes nothing ends the drain. Delivery order is the outbox order unless `shuffle` reorders it (OQ-128: unordered).
 */
export function sagaConsumers(h: Harness) {
  const ids = new UuidV7Generator();
  const log = decidedNotices(h);
  const probe: SagaProbe = { notices: log.notices, counts: [], alerts: [] };
  const monitor = {
    count: (metric: string, attrs: Readonly<Record<string, string>>) => probe.counts.push({ metric, attrs }),
    alert: (name: string, attrs: Readonly<Record<string, string>>) => probe.alerts.push({ name, attrs }),
  };
  const decider = new BookingPaymentDecider({
    // I7 slice 3 (OQ-342): the decider writes notice requests into the bookings outbox; R25 M1: the real intake decides them.
    uow: new PgBookingsUnitOfWork({ pool: h.built.pool, kek: KEK, ids, clock: h.clock }),
    ids,
    clock: h.clock,
    monitor,
  });
  const tenancy = h.built.services.tenancyQueries;
  const receivablesDeps = {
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
  const settlement = new BookingSettlement(
    receivablesDeps,
    { issue: async () => ({ hmac: new Uint8Array(), hmacKeyVersion: 1, sealed: new Uint8Array(), sealKeyVersion: 1 }) },
    monitor,
  );

  const rows = async (schema: 'receivables' | 'bookings', types: readonly string[]) =>
    (
      await h.db.superPool.query<{
        id: string;
        type: string;
        tenant_id: string;
        property_id: string | null;
        payload: Record<string, unknown>;
        occurred_at: Date;
      }>(
        `SELECT id, type, tenant_id, property_id, payload, occurred_at FROM ${schema}.outbox_event
          WHERE type = ANY($1::text[]) ORDER BY occurred_at, id`,
        [types],
      )
    ).rows;

  const PAYMENT_TYPES = ['receivables.payment.succeeded.v1', 'receivables.payment.reversed.v1'];
  const BOOKING_TYPES = [
    'bookings.booking.confirmed.v1',
    'bookings.booking.approved.v1',
    'bookings.booking.payment-unplaced.v1',
    'bookings.booking.rejected.v1',
    'bookings.booking.cancelled.v1',
    'bookings.booking.expired.v1',
  ];

  /** One delivery of every payment event to Bookings. */
  async function deliverPayments(opts: { shuffle?: boolean } = {}) {
    const list = await rows('receivables', PAYMENT_TYPES);
    if (opts.shuffle) list.reverse();
    for (const r of list) {
      const e = { eventId: r.id, tenantId: r.tenant_id, propertyId: r.property_id, payload: r.payload as never };
      if (r.type === 'receivables.payment.succeeded.v1') await decider.paymentSucceeded(e);
      else await decider.paymentReversed(e);
    }
    await log.sync();
  }

  /** One delivery of every Bookings decision to Receivables. */
  async function deliverDecisions(opts: { shuffle?: boolean } = {}) {
    const list = await rows('bookings', BOOKING_TYPES);
    if (opts.shuffle) list.reverse();
    for (const r of list) {
      await settlement.handle({
        eventId: r.id,
        eventType: r.type,
        tenantId: r.tenant_id,
        propertyId: r.property_id,
        payload: r.payload,
        // I6 slice 6 fix F2 (R26, OQ-281): as the worker, the decision's own time.
        occurredAt: new Date(r.occurred_at).toISOString(),
      });
      // Fix F12 (BKG-10): the payer's notice of an unplaced payment is sent from the committed event, as the worker does.
      if (r.type === 'bookings.booking.payment-unplaced.v1')
        await decider.notifyUnplaced({
          eventId: r.id,
          tenantId: r.tenant_id,
          propertyId: r.property_id,
          payload: r.payload as never,
        });
    }
    await log.sync();
  }

  return {
    probe,
    decider,
    settlement,
    deliverPayments,
    deliverDecisions,
    /** Drains both consumers until a pass changes nothing (three passes at most: payment, decision, settlement). */
    async drain(opts: { shuffle?: boolean } = {}) {
      for (let i = 0; i < 3; i += 1) {
        await deliverPayments(opts);
        await deliverDecisions(opts);
      }
    },
  };
}

/**
 * BR-MNY-04 after every scenario: each account's stored balance and advance equal the recomputation from its ledger; the advance
 * equals its lots' remainders; no lot is negative; live reservations never exceed what a lot still holds.
 */
export async function expectMoneyIdentities(h: Harness, tenantId: string, label: string): Promise<void> {
  const accounts = (
    await h.db.superPool.query<{ id: string; balance: string; advance: string; lb: string; la: string; lots: string }>(
      `SELECT a.id, a.balance_minor::text AS balance, a.advance_balance_minor::text AS advance,
              COALESCE((SELECT sum(l.balance_delta) FROM receivables.ledger_entry l WHERE l.account_id = a.id), 0)::text AS lb,
              COALESCE((SELECT sum(l.advance_delta) FROM receivables.ledger_entry l WHERE l.account_id = a.id), 0)::text AS la,
              (COALESCE((SELECT sum(c.original_minor) FROM receivables.advance_credit c
                          WHERE c.account_id = a.id
                            AND NOT EXISTS (SELECT 1 FROM receivables.advance_credit_reversal v WHERE v.lot_id = c.id)), 0)
               - COALESCE((SELECT sum(x.amount_minor) FROM receivables.credit_application x
                            JOIN receivables.advance_credit c ON c.id = x.lot_id
                           WHERE x.account_id = a.id
                             AND NOT EXISTS (SELECT 1 FROM receivables.advance_credit_reversal v WHERE v.lot_id = c.id)), 0))::text AS lots
         FROM receivables.billable_account a WHERE a.tenant_id = $1`,
      [tenantId],
    )
  ).rows;
  for (const a of accounts) {
    expect(a.balance, `${label}: account ${a.id} balance equals its ledger (BR-MNY-04)`).toBe(a.lb);
    expect(a.advance, `${label}: account ${a.id} advance equals its ledger (BR-MNY-04)`).toBe(a.la);
    expect(a.advance, `${label}: account ${a.id} advance equals its lots' remainders`).toBe(a.lots);
  }
  const over = (
    await h.db.superPool.query<{ id: string }>(
      `SELECT l.id FROM receivables.advance_credit l
        WHERE l.tenant_id = $1
          AND NOT EXISTS (SELECT 1 FROM receivables.advance_credit_reversal v WHERE v.lot_id = l.id)
          AND l.original_minor
              - COALESCE((SELECT sum(x.amount_minor) FROM receivables.credit_application x WHERE x.lot_id = l.id), 0)
              - COALESCE((SELECT sum(r.amount_minor) FROM receivables.advance_reservation r
                           WHERE r.lot_id = l.id AND r.kind = 'reserve'
                             AND NOT EXISTS (SELECT 1 FROM receivables.advance_reservation y WHERE y.releases_id = r.id)), 0) < 0`,
      [tenantId],
    )
  ).rows;
  expect(over, `${label}: no lot is reserved or applied beyond what it holds (OQ-212)`).toEqual([]);
}
