import { describe, expect, it } from 'vitest';
import { BOOKING_REFUND_CONSUMER, BookingRefunds } from './booking-refund';
import type { AccountRow, BookingChargeRow, CreditReservationRow, InvoiceRow, ReceivablesTx } from './ports';
import { PROPERTY, TENANT } from './testing';

/**
 * I6 slice 5 application receivables (OQ-210, OQ-212, OQ-217, BR-BIL-05, BR-BIL-08, BR-MNY-03, BR-MNY-04, ADR-0006, ADR-0015).
 * Receivables' consumer of `bookings.booking.refund-due.v1`, over a hand-built transaction. With a booking invoice: under the
 * ADR-0015 lock order (the posting gate FOR SHARE, the account FOR UPDATE, the invoice FOR UPDATE) a `booking_refund` lot of the
 * refund (at most the invoice total) and its `booking_refund` ledger row referring to the invoice, no document number, the invoice
 * never cancelled (BR-BIL-08); the part the invoice still owes is applied to it first (one credit application and one
 * `credit_applied` row), so only money the invoice received becomes free credit; `receivables.booking-refund.credited.v1`; one lot
 * per booking invoice (a redelivery or a second event is a no-op). Without an invoice: money still only reserved (a booking never
 * confirmed, a `not_postable` charge) is released as ordinary credit, never a lot on top; a refund that arrives before the
 * confirmation's settlement is retried (thrown, inbox not recorded). Synthetic values.
 */
const BOOKING = '0195f3a0-0000-7000-8000-0000000006b1';
const ACCOUNT = '0195f3a0-0000-7000-8000-0000000006a1';
const INVOICE = '0195f3a0-0000-7000-8000-0000000006c1';
const UNIT = '0195f3a0-0000-7000-8000-0000000006d9';
const NOW = new Date('2026-12-02T04:30:00Z');

const account = (over: Partial<AccountRow> = {}): AccountRow => ({
  id: ACCOUNT,
  tenantId: TENANT,
  propertyId: PROPERTY,
  unitId: UNIT,
  memberId: null,
  balanceMinor: 0n,
  advanceBalanceMinor: 0n,
  ledgerSeq: 7,
  version: 3,
  ...over,
});
const invoice = (over: Partial<InvoiceRow> = {}): InvoiceRow =>
  ({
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
    ...over,
  }) as InvoiceRow;
const charge = (over: Partial<BookingChargeRow> = {}): BookingChargeRow => ({
  bookingId: BOOKING,
  accountId: ACCOUNT,
  collectingEntityId: '0195f3a0-0000-7000-8000-0000000006e1',
  chargeHeadId: '0195f3a0-0000-7000-8000-0000000006c9',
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
  ...over,
});

interface World {
  account: AccountRow;
  invoice: InvoiceRow | null;
  charge: BookingChargeRow | null;
  closed: boolean;
  live: CreditReservationRow[];
  existingLot: string | null;
  locks: string[];
  inbox: string[];
  lots: Record<string, unknown>[];
  ledger: Record<string, unknown>[];
  applications: Record<string, unknown>[];
  invoiceUpdates: InvoiceRow[];
  advances: Record<string, unknown>[];
  outbox: { type: string; payload: Record<string, unknown> }[];
  audits: { action: string; after?: unknown }[];
  released: { ids: readonly string[]; reason: string }[];
}

function world(over: Partial<World> = {}) {
  const w: World = {
    account: account(),
    invoice: invoice(),
    charge: charge(),
    closed: false,
    live: [],
    existingLot: null,
    locks: [],
    inbox: [],
    lots: [],
    ledger: [],
    applications: [],
    invoiceUpdates: [],
    advances: [],
    outbox: [],
    audits: [],
    released: [],
    ...over,
  };
  const tx = {
    inbox: {
      seen: async (c: string, id: string) => w.inbox.includes(`${c}:${id}`),
      record: async (c: string, id: string) => void w.inbox.push(`${c}:${id}`),
    },
    settings: { lockGateForShare: async () => void w.locks.push('gate') },
    accounts: {
      get: async (id: string, opts: { forUpdate?: boolean } = {}) => {
        if (opts.forUpdate) w.locks.push(`account:${id}`);
        return id === w.account.id ? w.account : null;
      },
      getMany: async (ids: readonly string[], opts: { forUpdate?: boolean } = {}) => {
        if (opts.forUpdate) for (const id of ids) w.locks.push(`account:${id}`);
        return ids.filter((id) => id === w.account.id).map(() => w.account);
      },
      advance: async (id: string, next: { balance: bigint; advance: bigint; ledgerSeq: number }) => {
        w.advances.push({ id, ...next });
        w.account = {
          ...w.account,
          balanceMinor: next.balance,
          advanceBalanceMinor: next.advance,
          ledgerSeq: next.ledgerSeq,
        };
      },
    },
    invoices: {
      liveOfBooking: async (id: string) => (id === BOOKING ? w.invoice : null),
      get: async (id: string, opts: { forUpdate?: boolean } = {}) => {
        if (opts.forUpdate) w.locks.push('invoice');
        return w.invoice && w.invoice.id === id ? w.invoice : null;
      },
      update: async (row: InvoiceRow, expected: number) => {
        if (!w.invoice || w.invoice.version !== expected) return false;
        w.invoiceUpdates.push(row);
        w.invoice = row;
        return true;
      },
    },
    credit: {
      bookingRefundLotOf: async (invoiceId: string) => (invoiceId === INVOICE ? w.existingLot : null),
      insertLot: async (row: Record<string, unknown>) => {
        w.lots.push(row);
        w.existingLot = row.id as string;
      },
      insertApplication: async (row: Record<string, unknown>, reason: string | null) =>
        void w.applications.push({ ...row, reason }),
      liveReservationsOf: async () => w.live,
      releaseReservations: async (ids: readonly string[], reason: string) => {
        w.released.push({ ids, reason });
        w.live = w.live.filter((r) => !ids.includes(r.id));
      },
      insertReservations: async (rows: readonly CreditReservationRow[]) => void w.live.push(...rows),
      releasedReservationsOf: async () => [],
    },
    ledger: { append: async (row: Record<string, unknown>) => void w.ledger.push(row) },
    bookingCharges: {
      lockBooking: async (id: string) => void w.locks.push(`booking:${id}`),
      close: async () => {
        w.closed = true;
      },
      get: async () => w.charge,
      isClosed: async () => w.closed,
      settle: async (_b: string, to: { settlement: BookingChargeRow['settlement'] }) => {
        if (w.charge) w.charge = { ...w.charge, settlement: to.settlement };
      },
    },
    outbox: {
      append: async (e: { type: string; payload: Record<string, unknown> }) =>
        void w.outbox.push({ type: e.type, payload: e.payload }),
    },
    audit: { record: async (e: { action: string; after?: unknown }) => void w.audits.push(e) },
  } as unknown as ReceivablesTx;
  let n = 0;
  const deps = {
    uow: { run: async <T>(_s: unknown, fn: (t: ReceivablesTx) => Promise<T>) => fn(tx) },
    properties: { find: async () => ({ timezone: 'Asia/Kolkata' }) },
    ids: { next: () => `0195f3a0-0000-7000-8000-0000000008${String(n++).padStart(2, '0')}` },
    clock: { now: () => NOW },
  } as never;
  return { w, refunds: new BookingRefunds(deps) };
}

let serial = 0;
const refundDue = (over: Record<string, unknown> = {}) => ({
  eventId: `0195f3a0-0000-7000-8000-0000000009${String(serial++).padStart(2, '0')}`,
  tenantId: TENANT,
  propertyId: PROPERTY,
  payload: {
    bookingId: BOOKING,
    amenityId: '0195f3a0-0000-7000-8000-0000000006f1',
    memberId: '0195f3a0-0000-7000-8000-0000000006f2',
    unitId: UNIT,
    accountId: ACCOUNT,
    status: 'cancelled',
    initiator: 'consumer',
    feeMinor: '75000',
    taxMinor: '13500',
    depositMinor: '500000',
    refundMinor: '588500',
    ...over,
  },
});

describe('OQ-210 a refund on a paid booking invoice', () => {
  it('BR-BKG-05 / OQ-210: a booking_refund lot of the refund and its booking_refund ledger row referring to the invoice, under the gate, account and invoice locks; the invoice unchanged; credited.v1 and an audit row', async () => {
    const { w, refunds } = world();
    const e = refundDue();
    expect(await refunds.handle(e)).toBe('credited');
    expect(w.locks).toEqual([`booking:${BOOKING}`, 'gate', `account:${ACCOUNT}`, 'invoice']);
    expect(w.lots).toEqual([
      {
        id: '0195f3a0-0000-7000-8000-000000000800',
        accountId: ACCOUNT,
        creditOn: '2026-12-02',
        originalMinor: 588_500n,
        origin: 'booking_refund',
        refType: 'invoice',
        refId: INVOICE,
      },
    ]);
    expect(w.ledger).toEqual([
      {
        accountId: ACCOUNT,
        seq: 8,
        businessDate: '2026-12-02',
        entryType: 'booking_refund',
        refType: 'advance_credit',
        balanceDelta: 0n,
        advanceDelta: 588_500n,
        balanceAfter: 0n,
        advanceAfter: 588_500n,
        refId: '0195f3a0-0000-7000-8000-000000000800',
      },
    ]);
    expect(w.account).toMatchObject({ balanceMinor: 0n, advanceBalanceMinor: 588_500n, ledgerSeq: 8 });
    expect(w.applications).toEqual([]);
    expect(w.invoiceUpdates).toEqual([]);
    expect(w.outbox).toEqual([
      {
        type: 'receivables.booking-refund.credited.v1',
        payload: {
          bookingId: BOOKING,
          accountId: ACCOUNT,
          invoiceId: INVOICE,
          creditId: '0195f3a0-0000-7000-8000-000000000800',
          origin: 'booking_refund',
          requestedMinor: '588500',
          creditedMinor: '588500',
          appliedMinor: '0',
          creditedOn: '2026-12-02',
        },
      },
    ]);
    expect(w.audits.map((a) => a.action)).toEqual(['receivables.booking.refund_credited']);
    expect(w.inbox).toEqual([`${BOOKING_REFUND_CONSUMER}:${e.eventId}`]);
  });

  it('OQ-217 / OQ-210 (the cap): a reversed payment reopened the invoice: the refund is applied to it first, no free credit', async () => {
    const { w, refunds } = world({
      invoice: invoice({ status: 'posted', amountPaidMinor: 0n }),
      account: account({ balanceMinor: 677_000n }),
    });
    expect(await refunds.handle(refundDue({ feeMinor: '150000', taxMinor: '27000', refundMinor: '677000' }))).toBe(
      'credited',
    );
    expect(w.lots[0]).toMatchObject({ originalMinor: 677_000n, origin: 'booking_refund' });
    expect(w.applications).toEqual([
      {
        id: '0195f3a0-0000-7000-8000-000000000801',
        accountId: ACCOUNT,
        lotId: '0195f3a0-0000-7000-8000-000000000800',
        invoiceId: INVOICE,
        reversesId: null,
        amountMinor: 677_000n,
        reason: null,
      },
    ]);
    expect(w.ledger.map((l) => [l.entryType, l.balanceDelta, l.advanceDelta, l.balanceAfter, l.advanceAfter])).toEqual([
      ['booking_refund', 0n, 677_000n, 677_000n, 677_000n],
      ['credit_applied', -677_000n, -677_000n, 0n, 0n],
    ]);
    expect(w.invoiceUpdates).toEqual([
      expect.objectContaining({ status: 'paid', amountPaidMinor: 677_000n, version: 3 }),
    ]);
    expect(w.account).toMatchObject({ balanceMinor: 0n, advanceBalanceMinor: 0n, ledgerSeq: 9 });
    expect(w.outbox[0]?.payload).toMatchObject({
      requestedMinor: '677000',
      creditedMinor: '677000',
      appliedMinor: '677000',
    });
  });

  it('OQ-210: a partly paid invoice is settled first; the rest is free credit, never above what it received', async () => {
    const { w, refunds } = world({
      invoice: invoice({ status: 'partially_paid', amountPaidMinor: 400_000n }),
      account: account({ balanceMinor: 277_000n }),
    });
    expect(await refunds.handle(refundDue({ feeMinor: '150000', taxMinor: '27000', refundMinor: '677000' }))).toBe(
      'credited',
    );
    expect(w.applications[0]).toMatchObject({ amountMinor: 277_000n });
    expect(w.invoiceUpdates[0]).toMatchObject({ status: 'paid', amountPaidMinor: 677_000n });
    expect(w.account).toMatchObject({ balanceMinor: 0n, advanceBalanceMinor: 400_000n });
    expect(w.outbox[0]?.payload).toMatchObject({ creditedMinor: '677000', appliedMinor: '277000' });
  });

  it('OQ-210: one lot per booking invoice: a second refund-due (or a redelivery) is a no-op', async () => {
    const { w, refunds } = world();
    const e = refundDue();
    expect(await refunds.handle(e)).toBe('credited');
    expect(await refunds.handle(e)).toBe('duplicate');
    expect(await refunds.handle(refundDue())).toBe('duplicate');
    expect(w.lots).toHaveLength(1);
    expect(w.ledger).toHaveLength(1);
    expect(w.outbox).toHaveLength(1);
    expect(w.inbox).toHaveLength(2);
  });

  it('BR-BIL-08: a cancelled booking invoice is never credited (ignored, alerting nothing to the member)', async () => {
    const { w, refunds } = world({ invoice: invoice({ status: 'cancelled' }) });
    expect(await refunds.handle(refundDue())).toBe('ignored');
    expect(w.lots).toEqual([]);
  });
});

describe('OQ-212 money still only reserved is released as ordinary credit, never a lot on top', () => {
  const reserved: CreditReservationRow = {
    id: '0195f3a0-0000-7000-8000-0000000006e7',
    accountId: ACCOUNT,
    lotId: '0195f3a0-0000-7000-8000-0000000006a9',
    bookingId: BOOKING,
    paymentId: '0195f3a0-0000-7000-8000-0000000006f9',
    amountMinor: 677_000n,
  };

  it('OQ-212: no invoice, the booking closed before confirmation (pending approval rejected or cancelled): its reservation is released, no lot', async () => {
    const { w, refunds } = world({
      invoice: null,
      charge: charge({ settlement: 'awaiting', invoiceId: null }),
      closed: true,
      live: [reserved],
    });
    expect(
      await refunds.handle(
        refundDue({
          status: 'rejected',
          initiator: 'staff',
          feeMinor: '150000',
          taxMinor: '27000',
          refundMinor: '677000',
        }),
      ),
    ).toBe('released');
    expect(w.released).toEqual([{ ids: [reserved.id], reason: 'rejected' }]);
    expect(w.lots).toEqual([]);
    expect(w.outbox.map((o) => [o.type, o.payload.invoiceId, o.payload.creditedMinor])).toEqual([
      ['receivables.booking-refund.credited.v1', null, '677000'],
    ]);
  });

  it('OQ-240 / OQ-212: no invoice because the charge was not postable: the reservation left for staff is released as ordinary credit', async () => {
    const { w, refunds } = world({
      invoice: null,
      charge: charge({ settlement: 'not_postable', invoiceId: null }),
      live: [reserved],
    });
    expect(await refunds.handle(refundDue())).toBe('released');
    expect(w.released).toEqual([{ ids: [reserved.id], reason: 'cancelled' }]);
    expect(w.lots).toEqual([]);
  });

  it('OQ-212: already released (the cancellation came first): nothing more, released', async () => {
    const { w, refunds } = world({
      invoice: null,
      charge: charge({ settlement: 'released', invoiceId: null }),
      closed: true,
    });
    expect(await refunds.handle(refundDue())).toBe('released');
    expect(w.released).toEqual([]);
    expect(w.lots).toEqual([]);
  });

  it('ADR-0006 (reordered delivery): a refund before the confirmation was settled is retried (thrown; no inbox row, nothing written)', async () => {
    const { w, refunds } = world({
      invoice: null,
      charge: charge({ settlement: 'awaiting', invoiceId: null }),
      live: [reserved],
    });
    await expect(refunds.handle(refundDue())).rejects.toThrow(/before its booking invoice/);
    expect(w.inbox).toEqual([]);
    expect(w.released).toEqual([]);
    expect(w.lots).toEqual([]);
  });

  it('OQ-210: no invoice and no charge kept (nothing was ever paid through Receivables): unplaced (alerted, F7)', async () => {
    const { w, refunds } = world({ invoice: null, charge: null });
    expect(await refunds.handle(refundDue())).toBe('unplaced');
    expect(w.lots).toEqual([]);
  });

  it('OQ-128: a payload without a booking or with a malformed amount is ignored and recorded', async () => {
    const { w, refunds } = world();
    expect(await refunds.handle(refundDue({ refundMinor: '-1' }))).toBe('ignored');
    expect(w.lots).toEqual([]);
    expect(w.inbox).toHaveLength(1);
  });
});
