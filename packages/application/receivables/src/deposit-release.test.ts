import { describe, expect, it } from 'vitest';
import {
  DEPOSIT_RELEASE_CONSUMER,
  DEPOSIT_RELEASE_UNPLACED_ALERT,
  DepositReleaseNotReady,
  DepositReleases,
} from './deposit-release';
import type { AccountRow, BookingChargeRow, InvoiceRow, ReceivablesTx } from './ports';
import { PROPERTY, TENANT } from './testing';

/**
 * I6 slice 8 application receivables (BKG-12, OQ-220, OQ-225 / R13, OQ-210, OQ-262, BR-MNY-03, BR-MNY-04, ADR-0006, ADR-0015).
 * Receivables' consumer of `bookings.deposit.released.v1`, over a hand-built transaction. Under the booking lock (OQ-262) and the
 * ADR-0015 order (the posting gate FOR SHARE, the account FOR UPDATE, the invoice FOR UPDATE): a `deposit_release` lot of the
 * release, capped at the booking's deposit line, and its `deposit_released` ledger row, both naming the booking invoice; whatever
 * the invoice still owes (add to invoice unpaid, a payment reversed) is settled first from the lot, so only deposit money the
 * invoice actually received becomes free credit (R13); credited.v1 with origin deposit_release; one lot per booking invoice; the
 * inbox row in the same transaction. A forfeiture (released 0) writes no money. Synthetic values.
 */
const BOOKING = '0195f3a0-0000-7000-8000-0000000007b1';
const ACCOUNT = '0195f3a0-0000-7000-8000-0000000007a1';
const INVOICE = '0195f3a0-0000-7000-8000-0000000007c1';
const DEPOSIT = '0195f3a0-0000-7000-8000-0000000007d1';
const NOW = new Date('2026-12-02T04:30:00Z');

const account = (over: Partial<AccountRow> = {}): AccountRow => ({
  id: ACCOUNT,
  tenantId: TENANT,
  propertyId: PROPERTY,
  unitId: '0195f3a0-0000-7000-8000-0000000007d9',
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
  collectingEntityId: '0195f3a0-0000-7000-8000-0000000007e1',
  chargeHeadId: '0195f3a0-0000-7000-8000-0000000007c9',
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
  existingLot: string | null;
  locks: string[];
  inbox: string[];
  lots: Record<string, unknown>[];
  ledger: Record<string, unknown>[];
  applications: Record<string, unknown>[];
  invoiceUpdates: InvoiceRow[];
  outbox: { type: string; payload: Record<string, unknown> }[];
  audits: { action: string; after?: unknown }[];
  alerts: { name: string; attrs: Record<string, string> }[];
}

function world(over: Partial<World> = {}) {
  const w: World = {
    account: account(),
    invoice: invoice(),
    charge: charge(),
    existingLot: null,
    locks: [],
    inbox: [],
    lots: [],
    ledger: [],
    applications: [],
    invoiceUpdates: [],
    outbox: [],
    audits: [],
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
      advance: async (_id: string, next: { balance: bigint; advance: bigint; ledgerSeq: number }) => {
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
      bookingRefundLotOf: async () => null,
      depositReleaseLotOf: async (invoiceId: string) => (invoiceId === INVOICE ? w.existingLot : null),
      insertLot: async (row: Record<string, unknown>) => {
        w.lots.push(row);
        w.existingLot = row.id as string;
      },
      insertApplication: async (row: Record<string, unknown>, reason: string | null) =>
        void w.applications.push({ ...row, reason }),
    },
    ledger: { append: async (row: Record<string, unknown>) => void w.ledger.push(row) },
    bookingCharges: {
      lockBooking: async (id: string) => void w.locks.push(`booking:${id}`),
      get: async () => w.charge,
      isClosed: async () => false,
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
    alert: (name: string, attrs: Record<string, string>) => void w.alerts.push({ name, attrs }),
  };
  return { w, releases: new DepositReleases(deps, monitor) };
}

let serial = 0;
const releasedEvent = (over: Record<string, unknown> = {}) => ({
  eventId: `0195f3a0-0000-7000-8000-0000000009${String(serial++).padStart(2, '0')}`,
  tenantId: TENANT,
  propertyId: PROPERTY,
  payload: {
    bookingId: BOOKING,
    depositId: DEPOSIT,
    amenityId: '0195f3a0-0000-7000-8000-0000000007f1',
    memberId: '0195f3a0-0000-7000-8000-0000000007f2',
    accountId: ACCOUNT,
    state: 'released',
    heldMinor: '500000',
    releasedMinor: '500000',
    deductedMinor: '0',
    decidedBy: 'staff',
    version: 1,
    ...over,
  },
});

describe('BKG-12 / OQ-225 a released deposit on a paid booking invoice', () => {
  it('BKG-12 / R13: a deposit_release lot of the release and its deposit_released ledger row naming the invoice, under the booking, gate, account and invoice locks; credited.v1 (origin deposit_release) and an audit row', async () => {
    const { w, releases } = world();
    const e = releasedEvent();
    expect(await releases.handle(e)).toBe('credited');
    expect(w.locks).toEqual([`booking:${BOOKING}`, 'gate', `account:${ACCOUNT}`, 'invoice']);
    expect(w.lots).toEqual([
      {
        id: '0195f3a0-0000-7000-8000-000000000800',
        accountId: ACCOUNT,
        creditOn: '2026-12-02',
        originalMinor: 500_000n,
        origin: 'deposit_release',
        refType: 'invoice',
        refId: INVOICE,
      },
    ]);
    expect(w.ledger).toEqual([
      {
        accountId: ACCOUNT,
        seq: 8,
        businessDate: '2026-12-02',
        entryType: 'deposit_released',
        refType: 'advance_credit',
        balanceDelta: 0n,
        advanceDelta: 500_000n,
        balanceAfter: 0n,
        advanceAfter: 500_000n,
        refId: '0195f3a0-0000-7000-8000-000000000800',
      },
    ]);
    expect(w.applications).toEqual([]);
    expect(w.invoiceUpdates).toEqual([]);
    expect(w.account).toMatchObject({ balanceMinor: 0n, advanceBalanceMinor: 500_000n, ledgerSeq: 8 });
    expect(w.outbox).toEqual([
      {
        type: 'receivables.booking-refund.credited.v1',
        payload: {
          bookingId: BOOKING,
          accountId: ACCOUNT,
          invoiceId: INVOICE,
          creditId: '0195f3a0-0000-7000-8000-000000000800',
          origin: 'deposit_release',
          requestedMinor: '500000',
          creditedMinor: '500000',
          appliedMinor: '0',
          creditedOn: '2026-12-02',
        },
      },
    ]);
    expect(w.audits).toEqual([
      expect.objectContaining({
        action: 'receivables.booking.deposit_release_credited',
        after: {
          bookingId: BOOKING,
          depositId: DEPOSIT,
          invoiceId: INVOICE,
          requestedMinor: '500000',
          creditedMinor: '500000',
          appliedMinor: '0',
        },
      }),
    ]);
    expect(w.inbox).toEqual([`${DEPOSIT_RELEASE_CONSUMER}:${e.eventId}`]);
  });

  it('OQ-210 / R13: add to invoice, nothing paid: the release settles the invoice deposit part first; no free credit', async () => {
    const { w, releases } = world({
      invoice: invoice({ status: 'posted', amountPaidMinor: 0n }),
      account: account({ balanceMinor: 677_000n }),
    });
    expect(await releases.handle(releasedEvent())).toBe('credited');
    expect(w.applications).toEqual([
      {
        id: '0195f3a0-0000-7000-8000-000000000801',
        accountId: ACCOUNT,
        lotId: '0195f3a0-0000-7000-8000-000000000800',
        invoiceId: INVOICE,
        reversesId: null,
        amountMinor: 500_000n,
        reason: null,
      },
    ]);
    expect(w.ledger.map((l) => [l.entryType, l.balanceDelta, l.advanceDelta, l.balanceAfter, l.advanceAfter])).toEqual([
      ['deposit_released', 0n, 500_000n, 677_000n, 500_000n],
      ['credit_applied', -500_000n, -500_000n, 177_000n, 0n],
    ]);
    expect(w.invoiceUpdates).toEqual([
      expect.objectContaining({ status: 'partially_paid', amountPaidMinor: 500_000n, version: 3 }),
    ]);
    expect(w.account).toMatchObject({ balanceMinor: 177_000n, advanceBalanceMinor: 0n });
    expect(w.outbox[0]?.payload).toMatchObject({ creditedMinor: '500000', appliedMinor: '500000' });
  });

  it('R13: a part release on a paid invoice is free credit of that part only', async () => {
    const { w, releases } = world();
    expect(
      await releases.handle(
        releasedEvent({ state: 'partially_released', releasedMinor: '350000', deductedMinor: '150000' }),
      ),
    ).toBe('credited');
    expect(w.lots[0]).toMatchObject({ originalMinor: 350_000n });
    expect(w.account).toMatchObject({ advanceBalanceMinor: 350_000n });
  });

  it('R13: never more than the booking deposit line kept by Receivables', async () => {
    const { w, releases } = world({ charge: charge({ depositMinor: 300_000n }) });
    expect(await releases.handle(releasedEvent())).toBe('credited');
    expect(w.lots[0]).toMatchObject({ originalMinor: 300_000n });
    expect(w.outbox[0]?.payload).toMatchObject({ requestedMinor: '500000', creditedMinor: '300000' });
  });

  it('OQ-220: a forfeiture (released 0) writes no money and no credited.v1; the inbox row is recorded', async () => {
    const { w, releases } = world();
    expect(
      await releases.handle(releasedEvent({ state: 'forfeited', releasedMinor: '0', deductedMinor: '500000' })),
    ).toBe('forfeited');
    expect(w.lots).toEqual([]);
    expect(w.ledger).toEqual([]);
    expect(w.outbox).toEqual([]);
    expect(w.inbox).toHaveLength(1);
  });

  it('ADR-0006: a redelivery is a duplicate; a second release event for the same invoice is a no-op (one lot per invoice)', async () => {
    const { w, releases } = world();
    const e = releasedEvent();
    expect(await releases.handle(e)).toBe('credited');
    expect(await releases.handle(e)).toBe('duplicate');
    expect(await releases.handle(releasedEvent())).toBe('duplicate');
    expect(w.lots).toHaveLength(1);
    expect(w.ledger).toHaveLength(1);
    expect(w.outbox).toHaveLength(1);
  });

  it.each([
    ['BR-BIL-08: a cancelled booking invoice', { invoice: invoice({ status: 'cancelled' }) }],
    ['a booking whose deposit line is 0 (nothing to credit)', { charge: charge({ depositMinor: 0n }) }],
  ] as const)(
    'arch M1 / NFR-13: %s is never credited: not_creditable, recorded and alerted with ids only, no money',
    async (_label, over) => {
      const { w, releases } = world(over);
      expect(await releases.handle(releasedEvent())).toBe('not_creditable');
      expect(w.lots).toEqual([]);
      expect(w.ledger).toEqual([]);
      expect(w.outbox).toEqual([]);
      expect(w.inbox).toHaveLength(1);
      expect(w.alerts).toEqual([
        { name: DEPOSIT_RELEASE_UNPLACED_ALERT, attrs: { tenantId: TENANT, propertyId: PROPERTY, bookingId: BOOKING } },
      ]);
    },
  );

  it('arch M1: a forfeiture (released 0) is not an alert', async () => {
    const { w, releases } = world({ invoice: invoice({ status: 'cancelled' }) });
    expect(
      await releases.handle(releasedEvent({ state: 'forfeited', releasedMinor: '0', deductedMinor: '500000' })),
    ).toBe('forfeited');
    expect(w.alerts).toEqual([]);
  });

  it('ADR-0006: a release that arrives before the confirmation was settled (charge awaiting) is retried: thrown, no inbox row', async () => {
    const { w, releases } = world({ invoice: null, charge: charge({ settlement: 'awaiting', invoiceId: null }) });
    await expect(releases.handle(releasedEvent())).rejects.toBeInstanceOf(DepositReleaseNotReady);
    expect(w.inbox).toEqual([]);
    expect(w.lots).toEqual([]);
  });

  it.each([
    ['no charge kept', null],
    ['a not_postable charge', charge({ settlement: 'not_postable', invoiceId: null })],
    ['an invoiced charge whose invoice is gone', charge()],
  ])('NFR-13: %s: unplaced (recorded, alerted with ids only, no money)', async (_label, c) => {
    const { w, releases } = world({ invoice: null, charge: c });
    expect(await releases.handle(releasedEvent())).toBe('unplaced');
    expect(w.lots).toEqual([]);
    expect(w.inbox).toHaveLength(1);
    expect(w.alerts).toEqual([
      { name: DEPOSIT_RELEASE_UNPLACED_ALERT, attrs: { tenantId: TENANT, propertyId: PROPERTY, bookingId: BOOKING } },
    ]);
  });

  it("arch m2 / R13: a booking invoice found without Receivables' charge snapshot is unplaced and alerted; the event's held amount never caps the credit", async () => {
    const { w, releases } = world({ charge: null });
    expect(await releases.handle(releasedEvent())).toBe('unplaced');
    expect(w.lots).toEqual([]);
    expect(w.ledger).toEqual([]);
    expect(w.outbox).toEqual([]);
    expect(w.inbox).toHaveLength(1);
    expect(w.alerts).toEqual([
      { name: DEPOSIT_RELEASE_UNPLACED_ALERT, attrs: { tenantId: TENANT, propertyId: PROPERTY, bookingId: BOOKING } },
    ]);
  });

  it('OQ-128: a payload without a booking or with a malformed amount is ignored and recorded', async () => {
    const { w, releases } = world();
    expect(await releases.handle(releasedEvent({ releasedMinor: '-1' }))).toBe('ignored');
    expect(await releases.handle(releasedEvent({ bookingId: 7 }))).toBe('ignored');
    expect(w.lots).toEqual([]);
    expect(w.inbox).toHaveLength(2);
  });
});
