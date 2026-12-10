import { describe, expect, it } from 'vitest';
import { BookingRefunds } from './booking-refund';
import { DepositReleases } from './deposit-release';
import type { AccountRow, BookingChargeRow, InvoiceRow, ReceivablesTx } from './ports';
import { PROPERTY, TENANT } from './testing';

/**
 * I6 slice 8 fix F5 (arch M2; R13 / OQ-225, OQ-210, BR-MNY-04). The R13 cap is per invoice: a booking invoice may come to hold
 * both a `booking_refund` lot (slice 5) and a `deposit_release` lot (slice 8), and each consumer caps its new lot so the booking
 * lots on the invoice together never exceed what the invoice received. The API cannot reach an invoice with both lots (a
 * cancelled or rejected booking's deposit is never released), so the invoice is constructed here. Synthetic values.
 */
const BOOKING = '0195f3a0-0000-7000-8000-0000000005b1';
const ACCOUNT = '0195f3a0-0000-7000-8000-0000000005a1';
const INVOICE = '0195f3a0-0000-7000-8000-0000000005c1';
const REFUND_LOT = '0195f3a0-0000-7000-8000-0000000005e1';
const DEPOSIT_LOT = '0195f3a0-0000-7000-8000-0000000005e2';
const NOW = new Date('2026-12-04T04:30:00Z');

const charge: BookingChargeRow = {
  bookingId: BOOKING,
  accountId: ACCOUNT,
  collectingEntityId: '0195f3a0-0000-7000-8000-0000000005f1',
  chargeHeadId: '0195f3a0-0000-7000-8000-0000000005f2',
  taxRateBp: 1800,
  hsnSac: '999652',
  lineDescription: 'Amenity booking',
  roundOffEnabled: true,
  feeMinor: 150_000n,
  taxMinor: 27_000n,
  depositMinor: 500_000n,
  roundOffMinor: 0n,
  totalMinor: 677_000n,
  settlement: 'invoiced',
  settlementReason: null,
  invoiceId: INVOICE,
};

interface Lot {
  id: string;
  origin: 'booking_refund' | 'deposit_release';
  originalMinor: bigint;
}

function world(existing: Lot[]) {
  const lots: Lot[] = [...existing];
  const outbox: Record<string, unknown>[] = [];
  let account: AccountRow = {
    id: ACCOUNT,
    tenantId: TENANT,
    propertyId: PROPERTY,
    unitId: '0195f3a0-0000-7000-8000-0000000005d9',
    memberId: null,
    balanceMinor: 0n,
    advanceBalanceMinor: existing.reduce((s, l) => s + l.originalMinor, 0n),
    ledgerSeq: 9,
    version: 4,
  };
  let invoice = {
    id: INVOICE,
    tenantId: TENANT,
    propertyId: PROPERTY,
    accountId: ACCOUNT,
    status: 'paid',
    source: 'booking',
    bookingReference: BOOKING,
    totalMinor: 677_000n,
    amountPaidMinor: 677_000n,
    version: 2,
  } as InvoiceRow;
  const lotOf = (origin: Lot['origin']) => async (invoiceId: string) =>
    invoiceId === INVOICE ? (lots.find((l) => l.origin === origin)?.id ?? null) : null;
  const tx = {
    inbox: { seen: async () => false, record: async () => undefined },
    settings: { lockGateForShare: async () => undefined },
    accounts: {
      get: async (id: string) => (id === ACCOUNT ? account : null),
      advance: async (_id: string, n: { balance: bigint; advance: bigint; ledgerSeq: number }) => {
        account = { ...account, balanceMinor: n.balance, advanceBalanceMinor: n.advance, ledgerSeq: n.ledgerSeq };
      },
    },
    invoices: {
      liveOfBooking: async (id: string) => (id === BOOKING ? invoice : null),
      get: async (id: string) => (id === INVOICE ? invoice : null),
      update: async (row: InvoiceRow) => ((invoice = row), true),
    },
    credit: {
      bookingRefundLotOf: lotOf('booking_refund'),
      depositReleaseLotOf: lotOf('deposit_release'),
      getLot: async (id: string) => {
        const l = lots.find((x) => x.id === id);
        return l
          ? {
              id: l.id,
              accountId: ACCOUNT,
              creditOn: '2026-12-04',
              originalMinor: l.originalMinor,
              remainingMinor: l.originalMinor,
              origin: l.origin,
              reversed: false,
            }
          : null;
      },
      insertLot: async (row: { id: string; origin: Lot['origin']; originalMinor: bigint }) =>
        void lots.push({ id: row.id, origin: row.origin, originalMinor: row.originalMinor }),
      insertApplication: async () => undefined,
    },
    ledger: { append: async () => undefined },
    bookingCharges: {
      lockBooking: async () => undefined,
      get: async () => charge,
      isClosed: async () => false,
    },
    outbox: { append: async (e: { payload: Record<string, unknown> }) => void outbox.push(e.payload) },
    audit: { record: async () => undefined },
  } as unknown as ReceivablesTx;
  let n = 0;
  const deps = {
    uow: { run: async <T>(_s: unknown, fn: (t: ReceivablesTx) => Promise<T>) => fn(tx) },
    properties: { find: async () => ({ timezone: 'Asia/Kolkata' }) },
    ids: { next: () => `0195f3a0-0000-7000-8000-0000000006${String(n++).padStart(2, '0')}` },
    clock: { now: () => NOW },
  } as never;
  const sum = () => lots.reduce((s, l) => s + l.originalMinor, 0n);
  return { lots, outbox, sum, deposits: new DepositReleases(deps), refunds: new BookingRefunds(deps) };
}

const event = (payload: Record<string, unknown>) => ({
  eventId: '0195f3a0-0000-7000-8000-0000000007e1',
  tenantId: TENANT,
  propertyId: PROPERTY,
  payload,
});

describe('R13 / OQ-225 (arch M2) both booking lots on one invoice never exceed what it received', () => {
  it('R13 / BR-MNY-04: a deposit release on an invoice already holding a 4,000.00 refund lot is credited 2,770.00 at most', async () => {
    const w = world([{ id: REFUND_LOT, origin: 'booking_refund', originalMinor: 400_000n }]);
    const outcome = await w.deposits.handle(
      event({
        bookingId: BOOKING,
        depositId: '0195f3a0-0000-7000-8000-0000000005d1',
        accountId: ACCOUNT,
        state: 'released',
        heldMinor: '500000',
        releasedMinor: '500000',
        deductedMinor: '0',
      }),
    );
    expect(outcome).toBe('credited');
    expect(w.lots.find((l) => l.origin === 'deposit_release')?.originalMinor).toBe(277_000n);
    expect(w.sum()).toBe(677_000n);
    expect(w.outbox[0]).toMatchObject({ requestedMinor: '500000', creditedMinor: '277000' });
  });

  it('R13 / BR-MNY-04: a booking refund on an invoice already holding a 5,000.00 deposit lot is credited 1,770.00 at most', async () => {
    const w = world([{ id: DEPOSIT_LOT, origin: 'deposit_release', originalMinor: 500_000n }]);
    const outcome = await w.refunds.handle(
      event({ bookingId: BOOKING, refundMinor: '677000', status: 'cancelled', previousStatus: 'confirmed' }),
    );
    expect(outcome).toBe('credited');
    expect(w.lots.find((l) => l.origin === 'booking_refund')?.originalMinor).toBe(177_000n);
    expect(w.sum()).toBe(677_000n);
    expect(w.outbox[0]).toMatchObject({ requestedMinor: '677000', creditedMinor: '177000' });
  });
});
