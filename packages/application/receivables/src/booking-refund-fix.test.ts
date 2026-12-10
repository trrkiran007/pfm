import { describe, expect, it } from 'vitest';
import { BOOKING_REFUND_CONSUMER, BookingRefunds } from './booking-refund';
import type { AccountRow, BookingChargeRow, CreditReservationRow, InvoiceRow, ReceivablesTx } from './ports';
import { PROPERTY, TENANT } from './testing';

/**
 * I6 slice 5 fix pass, application receivables (OQ-210, OQ-212, OQ-262, OQ-264, OQ-274, BR-BKG-05, BR-MNY-04, ADR-0006, ADR-0015,
 * NFR-13). Receivables' consumer of `bookings.booking.refund-due.v1`:
 * - F2: it takes the per-booking lock the settlement takes (OQ-262) before it reads the booking invoice or the charge, then
 *   branches on the charge state; an `invoiced` charge without its invoice, or no charge at all, is an alerted `unplaced` outcome
 *   (ids only), never a quiet release.
 * - F3: a `not_postable` charge (a confirmed booking whose invoice could not be posted) releases only the refund as ordinary
 *   credit; the rest stays reserved for the OQ-264 staff exit and is alerted.
 * - F5: money never confirmed (a rejection, or a cancellation that left held or pending approval) is released by whichever of
 *   refund-due and the settlement consumer comes first: the refund consumer closes the charge under the booking lock and
 *   releases it; a confirmed booking's refund that comes before its settlement is still retried.
 * - F6 (OQ-274): `receivables.booking-refund.credited.v1` leaves on the release path too (no invoice, the released amount), so
 *   the member is always told.
 * - F7: the account comes from the invoice or the reservation; the payload's account is never needed.
 * - A refund of 0 releases nothing (mutant A11). Synthetic values.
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
  /** Releases already recorded for the booking (by the settlement consumer). */
  releasedBefore: (CreditReservationRow & { reason: string })[];
  reserved: CreditReservationRow[];
  closes: string[];
  alerts: { name: string; attrs: Record<string, string> }[];
  /** Runs when the booking lock is granted (a racing transaction that committed first). */
  onLock?: () => void;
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
    releasedBefore: [],
    reserved: [],
    closes: [],
    alerts: [],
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
        w.releasedBefore.push(...w.live.filter((r) => ids.includes(r.id)).map((r) => ({ ...r, reason })));
        w.live = w.live.filter((r) => !ids.includes(r.id));
      },
      insertReservations: async (rows: readonly CreditReservationRow[]) => {
        w.reserved.push(...rows);
        w.live = [...w.live, ...rows];
      },
      releasedReservationsOf: async () => w.releasedBefore,
    },
    ledger: { append: async (row: Record<string, unknown>) => void w.ledger.push(row) },
    bookingCharges: {
      lockBooking: async (id: string) => {
        w.locks.push(`booking:${id}`);
        w.onLock?.();
      },
      close: async (id: string, reason: string) => {
        w.closes.push(`${id}:${reason}`);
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
  const monitor = {
    count: () => undefined,
    alert: (name: string, attrs: Readonly<Record<string, string>>) => void w.alerts.push({ name, attrs: { ...attrs } }),
  };
  return { w, refunds: new BookingRefunds(deps, monitor) };
}

let serial = 0;
const refundDue = (over: Record<string, unknown> = {}) => ({
  eventId: `0195f3a0-0000-7000-8000-0000000019${String(serial++).padStart(2, '0')}`,
  tenantId: TENANT,
  propertyId: PROPERTY,
  payload: {
    bookingId: BOOKING,
    amenityId: '0195f3a0-0000-7000-8000-0000000006f1',
    memberId: '0195f3a0-0000-7000-8000-0000000006f2',
    unitId: UNIT,
    status: 'cancelled',
    previousStatus: 'confirmed',
    initiator: 'consumer',
    feeMinor: '75000',
    taxMinor: '13500',
    depositMinor: '500000',
    refundMinor: '588500',
    ...over,
  } as Record<string, unknown>,
});
const LOT = '0195f3a0-0000-7000-8000-0000000006a9';
const PAYMENT_ID = '0195f3a0-0000-7000-8000-0000000006f9';
const reserved: CreditReservationRow = {
  id: '0195f3a0-0000-7000-8000-0000000006e7',
  accountId: ACCOUNT,
  lotId: LOT,
  bookingId: BOOKING,
  paymentId: PAYMENT_ID,
  amountMinor: 677_000n,
};
const ALERT_ATTRS = { tenantId: TENANT, propertyId: PROPERTY, bookingId: BOOKING };

describe('OQ-262 (F2) the booking lock first, then the charge state decides', () => {
  it('OQ-262: the booking lock is taken before the gate, the account and the invoice', async () => {
    const { w, refunds } = world();
    expect(await refunds.handle(refundDue())).toBe('credited');
    expect(w.locks).toEqual([`booking:${BOOKING}`, 'gate', `account:${ACCOUNT}`, 'invoice']);
  });

  it('OQ-262: a settlement that committed while the refund waited for the booking lock is seen: the refund credits the invoice', async () => {
    const { w, refunds } = world({
      invoice: null,
      charge: charge({ settlement: 'awaiting', invoiceId: null }),
      live: [reserved],
    });
    w.onLock = () => {
      w.invoice = invoice();
      w.charge = charge();
      w.live = [];
    };
    expect(await refunds.handle(refundDue())).toBe('credited');
    expect(w.lots).toEqual([
      expect.objectContaining({ originalMinor: 588_500n, origin: 'booking_refund', refId: INVOICE }),
    ]);
    expect(w.released).toEqual([]);
  });

  it('OQ-210 / NFR-13: an invoiced charge whose invoice is gone is an alerted unplaced outcome (recorded, nothing released)', async () => {
    const { w, refunds } = world({ invoice: null, charge: charge(), live: [] });
    const e = refundDue();
    expect(await refunds.handle(e)).toBe('unplaced');
    expect(w.alerts).toEqual([{ name: 'receivables_booking_refund_unplaced', attrs: ALERT_ATTRS }]);
    expect(w.released).toEqual([]);
    expect(w.outbox).toEqual([]);
    expect(w.inbox).toEqual([`${BOOKING_REFUND_CONSUMER}:${e.eventId}`]);
  });

  it('OQ-210 (F7) / NFR-13: no invoice and no charge kept: an alerted unplaced outcome', async () => {
    const { w, refunds } = world({ invoice: null, charge: null });
    expect(await refunds.handle(refundDue())).toBe('unplaced');
    expect(w.alerts).toEqual([{ name: 'receivables_booking_refund_unplaced', attrs: ALERT_ATTRS }]);
  });

  it('OQ-210 (F7): a payload without an account credits the account of the booking invoice', async () => {
    const { w, refunds } = world();
    const e = refundDue();
    expect(e.payload).not.toHaveProperty('accountId');
    expect(await refunds.handle(e)).toBe('credited');
    expect(w.lots[0]).toMatchObject({ accountId: ACCOUNT });
  });
});

describe('BR-BKG-05 / OQ-264 (F3) a not_postable charge releases only the refund', () => {
  it('BR-BKG-05: a 0% tier cancellation releases the deposit as ordinary credit; fee and tax stay reserved for staff (alerted); credited.v1 reports the release', async () => {
    const { w, refunds } = world({
      invoice: null,
      charge: charge({ settlement: 'not_postable', invoiceId: null }),
      live: [reserved],
    });
    expect(
      await refunds.handle(refundDue({ feeMinor: '0', taxMinor: '0', depositMinor: '500000', refundMinor: '500000' })),
    ).toBe('released');
    expect(w.released).toEqual([{ ids: [reserved.id], reason: 'cancelled' }]);
    expect(w.reserved).toEqual([
      {
        id: expect.any(String),
        accountId: ACCOUNT,
        lotId: LOT,
        bookingId: BOOKING,
        paymentId: PAYMENT_ID,
        amountMinor: 177_000n,
      },
    ]);
    expect(w.live.reduce((s, r) => s + r.amountMinor, 0n)).toBe(177_000n);
    expect(w.locks.slice(0, 3)).toEqual([`booking:${BOOKING}`, 'gate', `account:${ACCOUNT}`]);
    expect(w.alerts).toEqual([{ name: 'receivables_booking_refund_partly_held', attrs: ALERT_ATTRS }]);
    expect(w.outbox).toEqual([
      {
        type: 'receivables.booking-refund.credited.v1',
        payload: {
          bookingId: BOOKING,
          accountId: ACCOUNT,
          invoiceId: null,
          creditId: LOT,
          origin: 'booking_refund',
          requestedMinor: '500000',
          creditedMinor: '500000',
          appliedMinor: '0',
          creditedOn: '2026-12-02',
        },
      },
    ]);
    expect(w.lots).toEqual([]);
  });

  it('OQ-54: a property cancellation of a not_postable booking refunds the whole reservation: all released, nothing kept, no alert', async () => {
    const { w, refunds } = world({
      invoice: null,
      charge: charge({ settlement: 'not_postable', invoiceId: null }),
      live: [reserved],
    });
    expect(
      await refunds.handle(
        refundDue({ initiator: 'property', feeMinor: '150000', taxMinor: '27000', refundMinor: '677000' }),
      ),
    ).toBe('released');
    expect(w.released).toEqual([{ ids: [reserved.id], reason: 'cancelled' }]);
    expect(w.reserved).toEqual([]);
    expect(w.alerts).toEqual([]);
    expect(w.outbox[0]?.payload).toMatchObject({ invoiceId: null, creditedMinor: '677000', appliedMinor: '0' });
  });
});

describe('ADR-0006 (F5) money never confirmed is released whichever event comes first', () => {
  it('BKG-07 / OQ-212: refund-due of a rejection before Receivables saw rejected.v1: the charge is closed and the reservation released at once, once', async () => {
    const { w, refunds } = world({
      invoice: null,
      charge: charge({ settlement: 'awaiting', invoiceId: null }),
      live: [reserved],
    });
    const e = refundDue({
      status: 'rejected',
      previousStatus: 'pending_approval',
      initiator: 'staff',
      feeMinor: '150000',
      taxMinor: '27000',
      refundMinor: '677000',
    });
    expect(await refunds.handle(e)).toBe('released');
    expect(w.closes).toEqual([`${BOOKING}:rejected`]);
    expect(w.released).toEqual([{ ids: [reserved.id], reason: 'rejected' }]);
    expect(w.outbox[0]).toEqual({
      type: 'receivables.booking-refund.credited.v1',
      payload: {
        bookingId: BOOKING,
        accountId: ACCOUNT,
        invoiceId: null,
        creditId: LOT,
        origin: 'booking_refund',
        requestedMinor: '677000',
        creditedMinor: '677000',
        appliedMinor: '0',
        creditedOn: '2026-12-02',
      },
    });
    expect(await refunds.handle(e)).toBe('duplicate');
    expect(w.released).toHaveLength(1);
    expect(w.outbox).toHaveLength(1);
  });

  it('OQ-212: refund-due of a cancellation that left pending approval, before the settlement saw cancelled.v1: closed and released', async () => {
    const { w, refunds } = world({
      invoice: null,
      charge: charge({ settlement: 'awaiting', invoiceId: null }),
      live: [reserved],
    });
    expect(
      await refunds.handle(
        refundDue({ previousStatus: 'pending_approval', feeMinor: '150000', taxMinor: '27000', refundMinor: '677000' }),
      ),
    ).toBe('released');
    expect(w.closes).toEqual([`${BOOKING}:cancelled`]);
    expect(w.released).toEqual([{ ids: [reserved.id], reason: 'cancelled' }]);
  });

  it('ADR-0006: a confirmed booking’s refund before its settlement is still retried (thrown, nothing written)', async () => {
    const { w, refunds } = world({
      invoice: null,
      charge: charge({ settlement: 'awaiting', invoiceId: null }),
      live: [reserved],
    });
    await expect(refunds.handle(refundDue({ previousStatus: 'confirmed' }))).rejects.toThrow(
      /before its booking invoice/,
    );
    expect(w.closes).toEqual([]);
    expect(w.released).toEqual([]);
    expect(w.inbox).toEqual([]);
  });

  it('OQ-274 (F6): the settlement released it first: the refund reports what was released for the rejection (credited.v1, invoice null)', async () => {
    const { w, refunds } = world({
      invoice: null,
      charge: charge({ settlement: 'released', invoiceId: null }),
      closed: true,
      releasedBefore: [{ ...reserved, reason: 'rejected' }],
    });
    expect(
      await refunds.handle(
        refundDue({
          status: 'rejected',
          previousStatus: 'pending_approval',
          initiator: 'staff',
          feeMinor: '150000',
          taxMinor: '27000',
          refundMinor: '677000',
        }),
      ),
    ).toBe('released');
    expect(w.released).toEqual([]);
    expect(w.outbox.map((o) => o.payload)).toEqual([
      expect.objectContaining({ invoiceId: null, creditId: LOT, requestedMinor: '677000', creditedMinor: '677000' }),
    ]);
  });

  it('OQ-128 (A11): a refund of 0 releases nothing and closes nothing (ignored)', async () => {
    const { w, refunds } = world({
      invoice: null,
      charge: charge({ settlement: 'awaiting', invoiceId: null }),
      live: [reserved],
    });
    expect(
      await refunds.handle(
        refundDue({
          status: 'rejected',
          previousStatus: 'pending_approval',
          feeMinor: '0',
          taxMinor: '0',
          depositMinor: '0',
          refundMinor: '0',
        }),
      ),
    ).toBe('ignored');
    expect(w.released).toEqual([]);
    expect(w.closes).toEqual([]);
    expect(w.outbox).toEqual([]);
  });
});
