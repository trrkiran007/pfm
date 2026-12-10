import { domainError } from '@propsquare/shared-kernel';
import { UseCaseAbort } from '@propsquare/application-kernel';
import { describe, expect, it } from 'vitest';
import { BOOKING_SETTLEMENT_CONSUMER, BookingSettlement } from './booking-settlement';
import { OnlinePaymentService } from './online-payments';
import type { BookingChargeRow, CreditReservationRow, InvoiceRow, ReceivablesTx } from './ports';
import { cancelInvoice } from './posting';
import { META, PROPERTY, TENANT } from './testing';

/**
 * I6 slice 4 fix pass, application receivables (OQ-212, OQ-213, OQ-240, OQ-262, ADR-0006 step 5, ADR-0015). The settlement over a
 * hand-built transaction: every refusal is a recorded, alerted `not_postable` and never a thrown retry (F6: a posting abort, a
 * moved total; F1: a charge whose reservation was released never posts from ordinary credit); the reservation accounts are an
 * internal invariant (F7); a cancellation releases only before confirmation (F2); a closed marker is written under the booking
 * lock for a pre-confirmation expiry or cancellation even with no reservation yet (F3a); a release marks the charge released only
 * when nothing of the booking stays reserved; releaseCredit releases only the named live reservation (F3b); a booking invoice is
 * never cancelled here (F9). Synthetic values.
 */
const BOOKING = '0195f3a0-0000-7000-8000-0000000005b1';
const ACCOUNT = '0195f3a0-0000-7000-8000-0000000005a1';
const OTHER_ACCOUNT = '0195f3a0-0000-7000-8000-0000000005a2';
const ENTITY = '0195f3a0-0000-7000-8000-0000000005e1';
const HEAD = '0195f3a0-0000-7000-8000-0000000005c1';
const PAYMENT = '0195f3a0-0000-7000-8000-0000000005f1';
const PAYMENT_2 = '0195f3a0-0000-7000-8000-0000000005f2';
const RES = '0195f3a0-0000-7000-8000-0000000005d1';
const RES_2 = '0195f3a0-0000-7000-8000-0000000005d2';

const charge = (over: Partial<BookingChargeRow> = {}): BookingChargeRow => ({
  bookingId: BOOKING,
  accountId: ACCOUNT,
  collectingEntityId: ENTITY,
  chargeHeadId: HEAD,
  taxRateBp: 1800,
  hsnSac: '999652',
  lineDescription: 'Amenity booking',
  roundOffEnabled: true,
  feeMinor: 150_000n,
  taxMinor: 27_000n,
  depositMinor: 500_000n,
  roundOffMinor: 0n,
  totalMinor: 677_000n,
  settlement: 'awaiting',
  settlementReason: null,
  invoiceId: null,
  ...over,
});
const reservation = (over: Partial<CreditReservationRow> = {}): CreditReservationRow => ({
  id: RES,
  accountId: ACCOUNT,
  lotId: '0195f3a0-0000-7000-8000-000000000571',
  bookingId: BOOKING,
  paymentId: PAYMENT,
  amountMinor: 677_000n,
  ...over,
});
const confirmedFacts = {
  bookingId: BOOKING,
  accountId: ACCOUNT,
  paymentOption: 'online',
  chargeHeadId: HEAD,
  taxRateBp: 1800,
  feeMinor: '150000',
  taxMinor: '27000',
  roundOffMinor: '0',
  depositMinor: '500000',
};

interface World {
  charge: BookingChargeRow | null;
  live: CreditReservationRow[];
  released: { ids: readonly string[]; reason: string }[];
  settled: { settlement: string; reason: string | null }[];
  closed: string[];
  locks: string[];
  inbox: string[];
  alerts: { name: string; attrs: Record<string, string> }[];
  audits: string[];
  savepoint: () => Promise<unknown>;
  savepoints: number;
}

function world(over: Partial<World> = {}) {
  const w: World = {
    charge: charge(),
    live: [reservation()],
    released: [],
    settled: [],
    closed: [],
    locks: [],
    inbox: [],
    alerts: [],
    audits: [],
    savepoint: async () => [{ invoice: { id: '0195f3a0-0000-7000-8000-000000000591', totalMinor: 677_000n } }],
    savepoints: 0,
    ...over,
  };
  const tx = {
    inbox: {
      seen: async (c: string, id: string) => w.inbox.includes(`${c}:${id}`),
      record: async (c: string, id: string) => {
        w.inbox.push(`${c}:${id}`);
      },
    },
    settings: {
      lockGateForShare: async () => {
        w.locks.push('gate');
        return null;
      },
    },
    accounts: {
      get: async (id: string, opts: { forUpdate?: boolean } = {}) => {
        if (opts.forUpdate) w.locks.push(`account:${id}`);
        return { id, unitId: '0195f3a0-0000-7000-8000-0000000005d9', memberId: null };
      },
      getMany: async (ids: readonly string[]) => {
        for (const id of ids) w.locks.push(`account:${id}`);
        return ids.map((id) => ({ id }));
      },
    },
    invoices: { liveOfBooking: async () => null },
    bookingCharges: {
      get: async () => w.charge,
      settle: async (_b: string, to: { settlement: BookingChargeRow['settlement']; reason: string | null }) => {
        w.settled.push({ settlement: to.settlement, reason: to.reason });
        if (w.charge) w.charge = { ...w.charge, settlement: to.settlement, settlementReason: to.reason };
      },
      lockBooking: async () => {
        w.locks.push('booking');
      },
      close: async (_b: string, reason: string) => {
        w.closed.push(reason);
      },
      isClosed: async () => w.closed.length > 0,
    },
    credit: {
      liveReservationsOf: async () => w.live,
      releaseReservations: async (ids: readonly string[], reason: string) => {
        w.released.push({ ids, reason });
        w.live = w.live.filter((r) => !ids.includes(r.id));
      },
    },
    audit: {
      record: async (e: { action: string }) => {
        w.audits.push(e.action);
      },
    },
    savepoint: async () => {
      w.savepoints += 1;
      w.locks.push('savepoint');
      return w.savepoint();
    },
  } as unknown as ReceivablesTx;
  let n = 0;
  const deps = {
    uow: { run: async <T>(_s: unknown, fn: (t: ReceivablesTx) => Promise<T>) => fn(tx) },
    properties: { find: async () => ({ timezone: 'Asia/Kolkata' }) },
    ids: { next: () => `0195f3a0-0000-7000-8000-0000000006${String(n++).padStart(2, '0')}` },
    clock: { now: () => new Date('2026-12-02T04:30:00Z') },
  } as never;
  const monitor = {
    count: () => undefined,
    alert: (name: string, attrs: Record<string, string>) => w.alerts.push({ name, attrs }),
  };
  return { w, tx, deps, settlement: new BookingSettlement(deps, {} as never, monitor) };
}

let serial = 0;
const event = (eventType: string, payload: Record<string, unknown>) => ({
  eventId: `0195f3a0-0000-7000-8000-0000000007${String(serial++).padStart(2, '0')}`,
  eventType,
  tenantId: TENANT,
  propertyId: PROPERTY,
  payload,
});
const confirmed = () => event('bookings.booking.confirmed.v1', confirmedFacts);
const cancelled = (previousStatus?: string) =>
  event('bookings.booking.cancelled.v1', { bookingId: BOOKING, ...(previousStatus ? { previousStatus } : {}) });

describe('OQ-240 / F6 every settlement refusal is a recorded, alerted not_postable, never a thrown retry', () => {
  it.each(['TAX_REGISTRATION_REQUIRED', 'INVALID_STATE'])(
    'OQ-240 / F6: postInvoices aborting %s ends not_postable with its code, an audit row, an alert and the inbox row; nothing thrown or released',
    async (code) => {
      const { w, settlement } = world({
        savepoint: async () => {
          throw new UseCaseAbort(domainError(code, 'refused'));
        },
      });
      const e = confirmed();
      expect(await settlement.handle(e)).toBe('not_postable');
      expect(w.settled).toEqual([{ settlement: 'not_postable', reason: code.toLowerCase() }]);
      expect(w.audits).toEqual(['receivables.booking.settlement_refused']);
      expect(w.alerts).toEqual([
        {
          name: 'receivables_booking_settlement_refused',
          attrs: { tenantId: TENANT, propertyId: PROPERTY, bookingId: BOOKING, reason: code.toLowerCase() },
        },
      ]);
      expect(w.inbox).toEqual([`${BOOKING_SETTLEMENT_CONSUMER}:${e.eventId}`]);
      expect(w.released).toEqual([]);
    },
  );

  it('F6: a posted total other than the snapshot total is not_postable total_mismatch, never a thrown error', async () => {
    const { w, settlement } = world({
      savepoint: async () => [{ invoice: { id: '0195f3a0-0000-7000-8000-000000000592', totalMinor: 676_900n } }],
    });
    expect(await settlement.handle(confirmed())).toBe('not_postable');
    expect(w.settled).toEqual([{ settlement: 'not_postable', reason: 'total_mismatch' }]);
    expect(w.alerts.map((a) => a.attrs.reason)).toEqual(['total_mismatch']);
    expect(w.released).toEqual([]);
  });

  it('OQ-212 / F1: a charge whose reservation was already released never posts from ordinary credit: not_postable reservation_released, audited, alerted', async () => {
    const { w, settlement } = world({
      charge: charge({ settlement: 'released', settlementReason: 'expired' }),
      live: [],
    });
    expect(await settlement.handle(confirmed())).toBe('not_postable');
    expect(w.savepoints).toBe(0);
    expect(w.settled).toEqual([{ settlement: 'not_postable', reason: 'reservation_released' }]);
    expect(w.audits).toEqual(['receivables.booking.settlement_refused']);
    expect(w.alerts.map((a) => a.attrs.reason)).toEqual(['reservation_released']);
  });

  it('F7: a live reservation of another account than the charge is an internal invariant broken: thrown before any posting (ids only)', async () => {
    const { w, settlement } = world({ live: [reservation({ accountId: OTHER_ACCOUNT })] });
    await expect(settlement.handle(confirmed())).rejects.toThrow(BOOKING);
    expect(w.savepoints).toBe(0);
  });
});

describe('OQ-212 / F2 a cancellation releases only before confirmation', () => {
  it.each(['held', 'pending_approval', undefined])(
    'OQ-212: a cancellation from %s releases the live reservations and marks the charge released',
    async (previousStatus) => {
      const { w, settlement } = world();
      expect(await settlement.handle(cancelled(previousStatus))).toBe('released');
      expect(w.released).toEqual([{ ids: [RES], reason: 'cancelled' }]);
      expect(w.settled).toEqual([{ settlement: 'released', reason: 'cancelled' }]);
    },
  );

  it.each(['confirmed', 'checked_in'])(
    'OQ-212: a cancellation from %s leaves the reservation for confirmed.v1 (no release, no closed marker)',
    async (previousStatus) => {
      const { w, settlement } = world();
      expect(await settlement.handle(cancelled(previousStatus))).toBe('ignored');
      expect(w.released).toEqual([]);
      expect(w.closed).toEqual([]);
      expect(w.charge?.settlement).toBe('awaiting');
    },
  );

  it('OQ-212 / F2: confirmed.v1 consumed after a confirmed booking’s cancellation still settles from its reservation', async () => {
    const { w, settlement } = world();
    expect(await settlement.handle(cancelled('confirmed'))).toBe('ignored');
    expect(await settlement.handle(confirmed())).toBe('invoiced');
    expect(w.released).toEqual([{ ids: [RES], reason: 'settled' }]);
  });
});

describe('OQ-262 / F3 no reservation leaks', () => {
  it.each([
    ['bookings.booking.expired.v1', 'expired'],
    ['bookings.booking.cancelled.v1', 'cancelled'],
    ['bookings.booking.rejected.v1', 'rejected'],
  ])(
    'OQ-262 / F3a: %s records the closed marker under the booking lock, even when nothing is reserved yet',
    async (type, reason) => {
      const { w, settlement } = world({ live: [], charge: null });
      expect(await settlement.handle(event(type, { bookingId: BOOKING, previousStatus: 'held' }))).toBe('ignored');
      expect(w.closed).toEqual([reason]);
      expect(w.locks[0]).toBe('booking');
    },
  );

  it('OQ-212: a release that leaves another reservation of the booking live keeps the charge awaiting (the confirmation settles from it)', async () => {
    const { w, settlement } = world({
      live: [reservation(), reservation({ id: RES_2, paymentId: PAYMENT_2 })],
    });
    expect(
      await settlement.handle(
        event('bookings.booking.payment-unplaced.v1', { bookingId: BOOKING, paymentId: PAYMENT_2 }),
      ),
    ).toBe('released');
    expect(w.released).toEqual([{ ids: [RES_2], reason: 'unplaced' }]);
    expect(w.settled).toEqual([]);
    expect(await settlement.handle(confirmed())).toBe('invoiced');
  });

  it('OQ-262 / F3b: releaseCredit releases the named live account-credit reservation only; another or a used one is never released', async () => {
    const credit = reservation({ paymentId: null });
    const { w, deps } = world({ live: [credit] });
    const service = new OnlinePaymentService(deps, {} as never, {} as never, {} as never, {
      count: () => undefined,
      alert: () => undefined,
    });
    const input = { tenantId: TENANT, propertyId: PROPERTY, bookingId: BOOKING };
    expect(await service.releaseBookingCredit({ ...input, reservationId: RES_2 })).toBe(0);
    expect(w.released).toEqual([]);
    expect(await service.releaseBookingCredit({ ...input, reservationId: RES })).toBe(1);
    expect(w.released).toEqual([{ ids: [RES], reason: 'unplaced' }]);
    expect(await service.releaseBookingCredit({ ...input, reservationId: RES })).toBe(0);
  });
});

describe('F9 a booking invoice is not cancelled through the staff cancellation (slices 5 and 6 define it)', () => {
  it('F9: cancelInvoice of a source booking invoice is 409 INVALID_STATE booking_invoice; nothing written', async () => {
    const invoice = {
      id: '0195f3a0-0000-7000-8000-000000000593',
      accountId: ACCOUNT,
      source: 'booking',
      status: 'posted',
      version: 1,
      amountPaidMinor: 0n,
      totalMinor: 677_000n,
      bookingReference: BOOKING,
    } as unknown as InvoiceRow;
    const writes: string[] = [];
    const tx = {
      settings: { lockGateForShare: async () => null },
      invoices: {
        get: async () => invoice,
        appliedCredit: async () => 0n,
        update: async () => {
          writes.push('invoice');
          return true;
        },
      },
      accounts: { get: async () => ({ id: ACCOUNT, ledgerSeq: 1, balanceMinor: 677_000n, advanceBalanceMinor: 0n }) },
      payments: { hasAllocations: async () => false },
      ledger: {
        append: async () => {
          writes.push('ledger');
        },
      },
    } as unknown as ReceivablesTx;
    const ctx = {
      tenantId: TENANT,
      propertyId: PROPERTY,
      timezone: 'Asia/Kolkata',
      actor: {} as never,
      meta: META,
      ids: { next: () => '0195f3a0-0000-7000-8000-000000000594' },
      clock: { now: () => new Date('2026-12-02T04:30:00Z') },
    };
    const run = cancelInvoice(tx, ctx as never, invoice.id, { reason: 'Synthetic', version: 1 });
    await expect(run).rejects.toBeInstanceOf(UseCaseAbort);
    await run.catch((e: UseCaseAbort) => {
      expect(e.error.code).toBe('INVALID_STATE');
      expect(e.error.details).toEqual([expect.objectContaining({ reason: 'booking_invoice' })]);
    });
    expect(writes).toEqual([]);
  });
});

describe('F16 the settlement mutants (S3, S5, S8)', () => {
  it('AMN-04 / mutant S3: charge facts that differ from the kept snapshot are not_postable snapshot_mismatch; nothing posted', async () => {
    const { w, settlement } = world();
    const e = event('bookings.booking.confirmed.v1', { ...confirmedFacts, feeMinor: '149999' });
    expect(await settlement.handle(e)).toBe('not_postable');
    expect(w.settled).toEqual([{ settlement: 'not_postable', reason: 'snapshot_mismatch' }]);
    expect(w.savepoints).toBe(0);
  });

  it('AMN-04 / mutant S5: a live booking invoice already posted makes a confirmation a duplicate; nothing posted or released', async () => {
    const { w, tx, settlement } = world();
    (tx.invoices as unknown as { liveOfBooking: () => Promise<unknown> }).liveOfBooking = async () => ({ id: 'x' });
    expect(await settlement.handle(confirmed())).toBe('duplicate');
    expect(w.savepoints).toBe(0);
    expect(w.released).toEqual([]);
  });

  it('ADR-0015 / mutant S8 / OQ-262 (I6 slice 5 fix F2): the booking lock, then the gate and the booking account are locked before the posting', async () => {
    const { w, settlement } = world();
    expect(await settlement.handle(confirmed())).toBe('invoiced');
    expect(w.locks.slice(0, 4)).toEqual(['booking', 'gate', `account:${ACCOUNT}`, 'savepoint']);
  });
});
