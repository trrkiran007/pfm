import {
  createAmenity,
  type ActiveBooking,
  type Amenity,
  type Booking,
  type BookingChargeSnapshot,
} from '@propsquare/domain-bookings';
import { describe, expect, it } from 'vitest';
import {
  BOOKING_PAYMENT_CONSUMER,
  BOOKING_REVERSAL_CONSUMER,
  BOOKING_UNPLACED_NOTICE_CONSUMER,
  BookingPaymentDecider,
  type PaymentSucceededInput,
} from './payment-saga';
import type { BookingPaymentRow, BookingsTx } from './ports';

/**
 * I6 slice 4 application (BR-BKG-03, BKG-04, BKG-07, OQ-09, OQ-128, OQ-142, OQ-216, OQ-217, OQ-224; ADR-0006 steps 4 and 6). The
 * Bookings consumers of `receivables.payment.succeeded.v1` and `receivables.payment.reversed.v1`: inbox and effect in one
 * transaction; the amenity row lock first, the clock read under it, then the booking row lock; one `booking_payment` row per
 * payment id, so a redelivery or a later event for the same payment changes nothing. A confirmation is announced with the
 * charge facts Receivables settles from; an unplaced payment is announced (`payment-unplaced.v1`) and counted. A reversal of the
 * deciding payment cancels a held or pending booking with refund 0 (system, `payment_reversed`) or flags a confirmed one and
 * alerts staff. Synthetic values.
 */
const TENANT = '0195f3a0-0000-7000-8000-000000000001';
const P = '0195f3a0-0000-7000-8000-000000000002';
const AMENITY = '0195f3a0-0000-7000-8000-000000000003';
const MEMBER = '0195f3a0-0000-7000-8000-0000000000b1';
const UNIT = '0195f3a0-0000-7000-8000-0000000000d1';
const BOOKING = '0195f3a0-0000-7000-8000-0000000000aa';
const PAYMENT = '0195f3a0-0000-7000-8000-0000000000f9';
const PAYMENT_2 = '0195f3a0-0000-7000-8000-0000000000fa';
const ACCOUNT = '0195f3a0-0000-7000-8000-0000000000ac';
const HEAD = '0195f3a0-0000-7000-8000-0000000000c1';
const ENTITY = '0195f3a0-0000-7000-8000-0000000000e1';
const EVENT = '0195f3a0-0000-7000-8000-0000000001e1';
const NOW = new Date('2026-12-01T04:30:00Z');
const START = new Date('2026-12-07T04:30:00Z');
const MINUTE = 60_000;

const CHARGE: BookingChargeSnapshot = {
  chargeHeadId: HEAD,
  taxRateBp: 1800,
  hsnSac: '999652',
  lineDescription: 'Amenity booking',
  roundOffEnabled: true,
  collectingEntityId: ENTITY,
  feeMinor: 100_000n,
  taxMinor: 18_000n,
  depositMinor: 100_000n,
  roundOffMinor: -40n,
  totalMinor: 217_960n,
};

const amenityOf = (approval = false): Amenity => {
  const r = createAmenity(
    {
      name: 'Party Hall',
      category: 'Hall',
      mode: 'exclusive',
      slotMinutes: 60,
      ...(approval ? { approvalMode: 'staff_approval' } : {}),
    },
    { id: AMENITY, tenantId: TENANT, propertyId: P },
  );
  if (!r.ok) throw new Error('fixture');
  return { ...r.value, status: 'active' };
};

const held = (over: Partial<Booking> = {}): Booking => ({
  id: BOOKING,
  tenantId: TENANT,
  propertyId: P,
  amenityId: AMENITY,
  unitId: UNIT,
  memberId: MEMBER,
  startsAt: START,
  endsAt: new Date(START.getTime() + 60 * MINUTE),
  blockedUntil: new Date(START.getTime() + 60 * MINUTE),
  headCount: 1,
  exclusive: true,
  status: 'held',
  holdExpiresAt: new Date(NOW.getTime() + 10 * MINUTE),
  feeMinor: 100_000n,
  taxMinor: 18_000n,
  depositMinor: 100_000n,
  refundMinor: 0n,
  currency: 'INR',
  termsHash: 'b'.repeat(64),
  canonicalTerms: '{"v":2}',
  amenitySnapshot: { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'auto_confirm' },
  cancellationTiers: [{ hoursBefore: 0, refundPercent: 0 }],
  createdByKind: 'consumer',
  decisionReason: null,
  cancelInitiator: null,
  cancelReason: null,
  version: 1,
  paymentOption: 'online',
  charge: CHARGE,
  pricedOn: '2026-12-01',
  ...over,
});

interface Probe {
  booking: Booking | null;
  amenity: Amenity;
  others: ActiveBooking[];
  rows: BookingPaymentRow[];
  inbox: Set<string>;
  locks: string[];
  updates: Booking[];
  outbox: { type: string; payload: Record<string, unknown> }[];
  audits: string[];
  reminders: number;
  voided: number;
  counts: string[];
  alerts: string[];
  sent: { templateKey: string; recipient: unknown }[];
  now: Date;
}

const newProbe = (over: Partial<Probe> = {}): Probe => ({
  booking: held(),
  amenity: amenityOf(),
  others: [],
  rows: [],
  inbox: new Set(),
  locks: [],
  updates: [],
  outbox: [],
  audits: [],
  reminders: 0,
  voided: 0,
  counts: [],
  alerts: [],
  sent: [],
  now: NOW,
  ...over,
});

function decider(probe: Probe) {
  const tx = {
    amenities: {
      get: async (id: string, opts: { forUpdate?: boolean } = {}) => {
        if (opts.forUpdate) probe.locks.push('amenity');
        return id === AMENITY ? probe.amenity : null;
      },
    },
    blackouts: { list: async () => [] },
    settings: { get: async () => null },
    bookings: {
      get: async (id: string, opts: { forUpdate?: boolean } = {}) => {
        if (opts.forUpdate) probe.locks.push('booking');
        return probe.booking && probe.booking.id === id ? probe.booking : null;
      },
      overlapping: async () => probe.others,
      update: async (b: Booking, expected: number) => {
        if (!probe.booking || probe.booking.version !== expected) return false;
        probe.updates.push(b);
        probe.booking = b;
        return true;
      },
      addReminders: async () => {
        probe.reminders += 1;
      },
      voidReminders: async () => {
        probe.voided += 1;
      },
    },
    payments: {
      forPayment: async (paymentId: string) => probe.rows.find((r) => r.paymentId === paymentId) ?? null,
      ofBooking: async (bookingId: string) => probe.rows.filter((r) => r.bookingId === bookingId),
      insert: async (row: BookingPaymentRow) => {
        probe.rows.push(row);
      },
    },
    inbox: {
      seen: async (consumer: string, id: string) => probe.inbox.has(`${consumer}:${id}`),
      record: async (consumer: string, id: string) => {
        probe.inbox.add(`${consumer}:${id}`);
      },
    },
    audit: {
      record: async (e: { action: string }) => {
        probe.audits.push(e.action);
      },
    },
    outbox: {
      append: async (e: { type: string; payload: Record<string, unknown> }) => {
        probe.outbox.push({ type: e.type, payload: e.payload });
      },
    },
    // I7 slice 3 (OQ-342): notices are requested through the unit of work.
    notifications: {
      request: async (m: { templateKey: string; recipient: unknown }) => {
        probe.sent.push({ templateKey: m.templateKey, recipient: m.recipient });
      },
    },
  } as unknown as BookingsTx;
  let n = 0;
  return new BookingPaymentDecider({
    uow: {
      run: async <T>(_scope: unknown, fn: (t: BookingsTx) => Promise<T>) => fn(tx),
      storedIdempotency: async () => null,
    },
    ids: { next: () => `0195f3a0-0000-7000-8000-0000000009${String(n++).padStart(2, '0')}` },
    clock: { now: () => probe.now },
    monitor: {
      count: (metric: string) => probe.counts.push(metric),
      alert: (name: string) => probe.alerts.push(name),
    },
  } as never);
}

const succeeded = (over: Partial<PaymentSucceededInput['payload']> = {}, eventId = EVENT): PaymentSucceededInput => ({
  eventId,
  tenantId: TENANT,
  propertyId: P,
  payload: {
    paymentId: PAYMENT,
    accountId: ACCOUNT,
    amountMinor: '217960',
    realisation: 'final',
    purpose: 'booking',
    bookingId: BOOKING,
    ...over,
  },
});
const reversed = (paymentId = PAYMENT, eventId = '0195f3a0-0000-7000-8000-0000000001e2') => ({
  eventId,
  tenantId: TENANT,
  propertyId: P,
  payload: { paymentId, accountId: ACCOUNT, purpose: 'booking' as const, bookingId: BOOKING },
});

describe('ADR-0006 step 4 / BR-BKG-03 / OQ-216 the payment-succeeded consumer of Bookings', () => {
  it('BKG-04: a live hold paid in full is confirmed under the amenity lock then the booking lock; announced with the charge facts; one booking_payment row; inbox recorded', async () => {
    const probe = newProbe();
    expect(await decider(probe).paymentSucceeded(succeeded())).toBe('confirmed');
    expect(probe.locks).toEqual(['amenity', 'booking']);
    expect(probe.booking?.status).toBe('confirmed');
    expect(probe.reminders).toBe(1);
    expect(probe.audits).toEqual(['bookings.booking.confirmed']);
    expect(probe.outbox).toEqual([
      {
        type: 'bookings.booking.confirmed.v1',
        payload: {
          bookingId: BOOKING,
          amenityId: AMENITY,
          memberId: MEMBER,
          unitId: UNIT,
          startsAt: START.toISOString(),
          endsAt: new Date(START.getTime() + 60 * MINUTE).toISOString(),
          headCount: 1,
          status: 'confirmed',
          createdByKind: 'consumer',
          accountId: ACCOUNT,
          paymentOption: 'online',
          chargeHeadId: HEAD,
          taxRateBp: 1800,
          feeMinor: '100000',
          taxMinor: '18000',
          roundOffMinor: '-40',
          depositMinor: '100000',
        },
      },
    ]);
    expect(probe.rows).toEqual([
      expect.objectContaining({
        bookingId: BOOKING,
        paymentId: PAYMENT,
        accountId: ACCOUNT,
        amountMinor: 217_960n,
        source: 'online',
        outcome: 'confirmed',
        reason: null,
      }),
    ]);
    expect(probe.inbox.has(`${BOOKING_PAYMENT_CONSUMER}:${EVENT}`)).toBe(true);
  });

  it('BKG-07: on a staff-approval amenity the paid hold waits as pending approval (announced as pending, no charge facts yet)', async () => {
    const probe = newProbe({
      amenity: amenityOf(true),
      booking: held({
        amenitySnapshot: { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'staff_approval' },
      }),
    });
    expect(await decider(probe).paymentSucceeded(succeeded())).toBe('pending_approval');
    expect(probe.outbox.map((e) => e.type)).toEqual(['bookings.booking.pending-approval.v1']);
    expect(probe.rows[0]?.outcome).toBe('pending_approval');
    expect(probe.reminders).toBe(0);
  });

  it('ADR-0006: the same event again is a duplicate; the same payment under another event id changes nothing either', async () => {
    const probe = newProbe();
    const d = decider(probe);
    await d.paymentSucceeded(succeeded());
    expect(await d.paymentSucceeded(succeeded())).toBe('duplicate');
    expect(await d.paymentSucceeded(succeeded({}, '0195f3a0-0000-7000-8000-0000000001e9'))).toBe('duplicate');
    expect(probe.updates).toHaveLength(1);
    expect(probe.rows).toHaveLength(1);
    expect(probe.outbox).toHaveLength(1);
  });

  it('OQ-147: a payment for invoices is not this consumer’s: recorded in the inbox, nothing else', async () => {
    const probe = newProbe();
    expect(await decider(probe).paymentSucceeded(succeeded({ purpose: 'invoices', bookingId: undefined }))).toBe(
      'ignored',
    );
    expect(probe.rows).toHaveLength(0);
    expect(probe.outbox).toHaveLength(0);
    expect(probe.inbox.size).toBe(1);
  });

  it('BR-BKG-03 / OQ-09: a payment after the hold expired, slot free, is confirmed late', async () => {
    const probe = newProbe({ booking: held({ status: 'expired' }) });
    expect(await decider(probe).paymentSucceeded(succeeded())).toBe('confirmed');
    expect(probe.booking?.status).toBe('confirmed');
  });

  it('BR-BKG-03: a late payment whose slot was taken is unplaced: announced, counted, the member told; the booking stays expired', async () => {
    const other: ActiveBooking = {
      id: '0195f3a0-0000-7000-8000-0000000000ab',
      startsAt: START,
      blockedUntil: new Date(START.getTime() + 60 * MINUTE),
      headCount: 1,
      status: 'held',
      holdExpiresAt: new Date(NOW.getTime() + 5 * MINUTE),
      exclusive: true,
    };
    const probe = newProbe({ booking: held({ status: 'expired' }), others: [other] });
    expect(await decider(probe).paymentSucceeded(succeeded())).toBe('unplaced');
    expect(probe.updates).toHaveLength(0);
    expect(probe.outbox).toEqual([
      {
        type: 'bookings.booking.payment-unplaced.v1',
        payload: {
          bookingId: BOOKING,
          amenityId: AMENITY,
          memberId: MEMBER,
          unitId: UNIT,
          accountId: ACCOUNT,
          paymentId: PAYMENT,
          amountMinor: '217960',
          bookingStatus: 'expired',
          outcome: 'slot_taken',
        },
      },
    ]);
    expect(probe.rows[0]).toMatchObject({ outcome: 'unplaced', reason: 'slot_taken' });
    expect(probe.counts).toEqual(['booking_payment_unplaced']);
    // F12 (OQ-261, A7): the payer is told from the committed payment-unplaced.v1 (notifyUnplaced), never after commit here.
    expect(probe.sent).toEqual([]);
  });

  it('OQ-216: a booking that does not exist: unplaced booking_not_found with null booking facts; no lock taken', async () => {
    const probe = newProbe({ booking: null });
    expect(await decider(probe).paymentSucceeded(succeeded())).toBe('unplaced');
    expect(probe.locks).toEqual([]);
    expect(probe.outbox[0]?.payload).toMatchObject({
      amenityId: null,
      memberId: null,
      unitId: null,
      bookingStatus: null,
      outcome: 'booking_not_found',
    });
    expect(probe.sent).toEqual([]);
  });

  it('OQ-128: a payment subject to realisation is unplaced not_final; OQ-142: a capture under review is unplaced capture_review', async () => {
    const a = newProbe();
    expect(await decider(a).paymentSucceeded(succeeded({ realisation: 'subject_to_realisation' }))).toBe('unplaced');
    expect(a.outbox[0]?.payload.outcome).toBe('not_final');
    const b = newProbe();
    expect(await decider(b).paymentSucceeded(succeeded({ captureReview: 'second_capture' }))).toBe('unplaced');
    expect(b.outbox[0]?.payload.outcome).toBe('capture_review');
  });

  it('OQ-142 / OQ-216: a second payment for a booking another payment already confirmed is unplaced already_paid', async () => {
    const probe = newProbe();
    const d = decider(probe);
    await d.paymentSucceeded(succeeded());
    expect(await d.paymentSucceeded(succeeded({ paymentId: PAYMENT_2 }, '0195f3a0-0000-7000-8000-0000000001e3'))).toBe(
      'unplaced',
    );
    expect(probe.outbox[1]?.payload).toMatchObject({ paymentId: PAYMENT_2, outcome: 'already_paid' });
    expect(probe.rows.map((r) => r.outcome)).toEqual(['confirmed', 'unplaced']);
  });

  it('OQ-216: an amount other than the snapshot total is unplaced amount_mismatch', async () => {
    const probe = newProbe();
    expect(await decider(probe).paymentSucceeded(succeeded({ amountMinor: '217961' }))).toBe('unplaced');
    expect(probe.outbox[0]?.payload.outcome).toBe('amount_mismatch');
  });
});

describe('ADR-0006 step 6 / OQ-217 the payment-reversed consumer of Bookings', () => {
  it('OQ-217 / OQ-224: the reversal of the payment that put a booking in pending approval cancels it by the system with refund 0', async () => {
    const probe = newProbe({
      booking: held({ status: 'pending_approval' }),
      rows: [
        {
          id: '0195f3a0-0000-7000-8000-0000000007a1',
          bookingId: BOOKING,
          paymentId: PAYMENT,
          reservationId: null,
          accountId: ACCOUNT,
          amountMinor: 217_960n,
          source: 'online',
          outcome: 'pending_approval',
          reason: null,
        },
      ],
    });
    expect(await decider(probe).paymentReversed(reversed())).toBe('cancelled');
    expect(probe.locks).toEqual(['booking']);
    expect(probe.booking).toMatchObject({ status: 'cancelled', refundMinor: 0n, cancelInitiator: null });
    expect(probe.voided).toBe(1);
    expect(probe.outbox).toEqual([
      {
        type: 'bookings.booking.cancelled.v1',
        payload: expect.objectContaining({
          bookingId: BOOKING,
          status: 'cancelled',
          cancelInitiator: null,
          refundMinor: '0',
          systemReason: 'payment_reversed',
          previousStatus: 'pending_approval',
        }),
      },
    ]);
    expect(probe.inbox.has(`${BOOKING_REVERSAL_CONSUMER}:0195f3a0-0000-7000-8000-0000000001e2`)).toBe(true);
  });

  it('OQ-217: a confirmed booking stays confirmed, flagged payment reversed, and staff are alerted (ids only)', async () => {
    const probe = newProbe({
      booking: held({ status: 'confirmed' }),
      rows: [
        {
          id: '0195f3a0-0000-7000-8000-0000000007a1',
          bookingId: BOOKING,
          paymentId: PAYMENT,
          reservationId: null,
          accountId: ACCOUNT,
          amountMinor: 217_960n,
          source: 'online',
          outcome: 'confirmed',
          reason: null,
        },
      ],
    });
    expect(await decider(probe).paymentReversed(reversed())).toBe('flagged');
    expect(probe.booking?.status).toBe('confirmed');
    expect(probe.booking?.paymentReversedAt).toEqual(NOW);
    expect(probe.alerts).toEqual(['booking_payment_reversed']);
    expect(probe.audits).toEqual(['bookings.booking.payment_reversed']);
    // F12 (R20, OQ-261, A7): the flag and its event in one transaction; the ops alert stays.
    expect(probe.outbox).toEqual([
      {
        type: 'bookings.booking.payment-reversed.v1',
        payload: { bookingId: BOOKING, paymentId: PAYMENT, amenityId: AMENITY, occurredAt: NOW.toISOString() },
      },
    ]);
  });

  it('OQ-217: a reversal that arrives before its payment was decided is recorded, so the later success confirms nothing', async () => {
    const probe = newProbe();
    const d = decider(probe);
    expect(await d.paymentReversed(reversed())).toBe('recorded');
    expect(probe.rows[0]).toMatchObject({ paymentId: PAYMENT, outcome: 'unplaced', reason: 'payment_reversed' });
    expect(await d.paymentSucceeded(succeeded())).toBe('duplicate');
    expect(probe.booking?.status).toBe('held');
  });

  it('OQ-217: the reversal of a payment that confirmed nothing changes no booking', async () => {
    const probe = newProbe({ booking: held({ status: 'expired' }) });
    const d = decider(probe);
    probe.others = [
      {
        id: '0195f3a0-0000-7000-8000-0000000000ab',
        startsAt: START,
        blockedUntil: new Date(START.getTime() + 60 * MINUTE),
        headCount: 1,
        status: 'confirmed',
        holdExpiresAt: null,
        exclusive: true,
      },
    ];
    await d.paymentSucceeded(succeeded());
    const before = probe.updates.length;
    expect(await d.paymentReversed(reversed())).toBe('ignored');
    expect(probe.updates.length).toBe(before);
  });
});

describe('I6 slice 4 fix pass: R18 late approval, R20 reversal event, F12 the unplaced notice from the outbox', () => {
  it('OQ-256 / R18: a late payment of an expired staff-approval hold, slot free, moves it to pending approval (announced, recorded)', async () => {
    const probe = newProbe({
      booking: held({
        status: 'expired',
        amenitySnapshot: { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'staff_approval' },
      }),
      amenity: amenityOf(true),
    });
    expect(await decider(probe).paymentSucceeded(succeeded())).toBe('pending_approval');
    expect(probe.booking?.status).toBe('pending_approval');
    expect(probe.locks).toEqual(['amenity', 'booking']);
    expect(probe.outbox.map((e) => e.type)).toEqual(['bookings.booking.pending-approval.v1']);
    expect(probe.rows).toEqual([
      expect.objectContaining({ paymentId: PAYMENT, outcome: 'pending_approval', reason: null }),
    ]);
  });

  it('OQ-256 / R18: the same late approval payment with its slot taken stays unplaced slot_taken', async () => {
    const probe = newProbe({
      booking: held({
        status: 'expired',
        amenitySnapshot: { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'staff_approval' },
      }),
      amenity: amenityOf(true),
      others: [
        {
          id: '0195f3a0-0000-7000-8000-0000000000ab',
          startsAt: START,
          blockedUntil: new Date(START.getTime() + 60 * MINUTE),
          headCount: 1,
          status: 'confirmed',
          holdExpiresAt: null,
          exclusive: true,
        },
      ],
    });
    expect(await decider(probe).paymentSucceeded(succeeded())).toBe('unplaced');
    expect(probe.booking?.status).toBe('expired');
    expect(probe.rows[0]).toMatchObject({ outcome: 'unplaced', reason: 'slot_taken' });
  });

  it('OQ-217 / F2: a held booking cancelled by its reversal names the status it left (held)', async () => {
    const probe = newProbe({
      rows: [
        {
          id: '0195f3a0-0000-7000-8000-0000000007a1',
          bookingId: BOOKING,
          paymentId: PAYMENT,
          reservationId: null,
          accountId: ACCOUNT,
          amountMinor: 217_960n,
          source: 'online',
          outcome: 'confirmed',
          reason: null,
        },
      ],
    });
    expect(await decider(probe).paymentReversed(reversed())).toBe('cancelled');
    expect(probe.outbox[0]?.payload).toMatchObject({ previousStatus: 'held', systemReason: 'payment_reversed' });
  });

  it('F12 (BKG-10, OQ-261): the payer is told once from payment-unplaced.v1 (inbox, idempotency key = event id); a redelivery sends nothing', async () => {
    const probe = newProbe();
    const d = decider(probe);
    const notice = {
      eventId: '0195f3a0-0000-7000-8000-0000000001f1',
      tenantId: TENANT,
      propertyId: P,
      payload: {
        bookingId: BOOKING,
        memberId: MEMBER,
        paymentId: PAYMENT,
        amountMinor: '217960',
        outcome: 'slot_taken',
      },
    };
    expect(await d.notifyUnplaced(notice)).toBe('sent');
    expect(probe.sent).toEqual([{ templateKey: 'booking.payment_unplaced', recipient: { memberId: MEMBER } }]);
    expect(probe.inbox.has(`${BOOKING_UNPLACED_NOTICE_CONSUMER}:${notice.eventId}`)).toBe(true);
    expect(await d.notifyUnplaced(notice)).toBe('duplicate');
    expect(probe.sent).toHaveLength(1);
  });

  it('F12: a payment whose booking was not found (no member) is recorded and nobody is told', async () => {
    const probe = newProbe();
    const r = await decider(probe).notifyUnplaced({
      eventId: '0195f3a0-0000-7000-8000-0000000001f2',
      tenantId: TENANT,
      propertyId: P,
      payload: {
        bookingId: BOOKING,
        memberId: null,
        paymentId: PAYMENT,
        amountMinor: '217960',
        outcome: 'booking_not_found',
      },
    });
    expect(r).toBe('skipped');
    expect(probe.sent).toEqual([]);
    expect(probe.inbox.size).toBe(1);
  });
});

describe('F16 the decider mutants (D2, D4, D10)', () => {
  it('OQ-216 / mutant D10: the clock is read under the amenity lock: a hold that lapsed while the lock was awaited is late (slot taken: unplaced)', async () => {
    const other: ActiveBooking = {
      id: '0195f3a0-0000-7000-8000-0000000000ab',
      startsAt: START,
      blockedUntil: new Date(START.getTime() + 60 * MINUTE),
      headCount: 1,
      status: 'held',
      holdExpiresAt: new Date(NOW.getTime() + 30 * MINUTE),
      exclusive: true,
    };
    const probe = newProbe({ others: [other] });
    const d = decider(probe);
    const lockAt = probe.locks.push.bind(probe.locks);
    probe.locks.push = (...items: string[]) => {
      if (items.includes('amenity')) probe.now = new Date(NOW.getTime() + 11 * MINUTE);
      return lockAt(...items);
    };
    expect(await d.paymentSucceeded(succeeded())).toBe('unplaced');
    expect(probe.rows[0]).toMatchObject({ outcome: 'unplaced', reason: 'slot_taken' });
  });

  it('OQ-216 / mutant D4: a held booking with another payment already decided confirmed for it is unplaced already_paid', async () => {
    const probe = newProbe({
      rows: [
        {
          id: '0195f3a0-0000-7000-8000-0000000007a9',
          bookingId: BOOKING,
          paymentId: PAYMENT_2,
          reservationId: null,
          accountId: ACCOUNT,
          amountMinor: 217_960n,
          source: 'online',
          outcome: 'confirmed',
          reason: null,
        },
      ],
    });
    expect(await decider(probe).paymentSucceeded(succeeded())).toBe('unplaced');
    expect(probe.rows[1]).toMatchObject({ paymentId: PAYMENT, outcome: 'unplaced', reason: 'already_paid' });
    expect(probe.booking?.status).toBe('held');
  });

  it('ADR-0006 / mutant D2: a delivery of the same event recorded while the locks were awaited is a duplicate under the locks', async () => {
    const probe = newProbe();
    const d = decider(probe);
    const lockAt = probe.locks.push.bind(probe.locks);
    probe.locks.push = (...items: string[]) => {
      if (items.includes('booking')) probe.inbox.add(`${BOOKING_PAYMENT_CONSUMER}:${EVENT}`);
      return lockAt(...items);
    };
    expect(await d.paymentSucceeded(succeeded())).toBe('duplicate');
    expect(probe.rows).toEqual([]);
    expect(probe.updates).toEqual([]);
  });
});
