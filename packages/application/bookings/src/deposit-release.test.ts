import { type Booking, type BookingChargeSnapshot, type BookingState } from '@propsquare/domain-bookings';
import type { AuditEntry } from '@propsquare/application-kernel';
import { type Actor, type Grant } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import {
  BOOKING_DEPOSIT_RELEASE_WITHOUT_ACCOUNT_ALERT,
  BOOKING_DEPOSIT_UNDECIDED_ALERT,
  BookingDepositService,
  depositView,
  type DepositReleaseInput,
} from './deposit-release';
import { toBookingDto } from './dto';
import {
  BOOKING_DEPOSIT_FORFEIT_NOTICE_CONSUMER,
  BOOKING_DEPOSIT_NOTICE_CONSUMER,
  BOOKING_REFUND_NOTICE_CONSUMER,
  BookingPaymentDecider,
} from './payment-saga';
import type { BookingDepositRow, BookingJobTx, BookingPaymentRow, BookingsDeps, BookingsTx } from './ports';
import { BookingScheduledJobs, type BookingJobsDeps } from './scheduled-jobs';

/**
 * I6 slice 8 application (BKG-12, BR-BKG-09, BKG-11, BKG-10, OQ-220, OQ-221, OQ-225, R13, ADR-0006, ADR-0007, ADR-0014,
 * BR-ACC-01). Staff with `booking:update` (tenant admin, property manager, front desk) decide the deposit of an ended paid booking
 * once, behind `bkg.deposit_release`: the booking row locked, its version checked, then the deposit row, an audit row (the
 * reason's length only, never its words) and `bookings.deposit.released.v1` commit together, idempotent on the key. Flag off:
 * the route is the P1 404 FEATURE_DISABLED, and the system sweep releases every ended deposit in full on the injected clock; flag
 * on: the sweep does nothing. The deposit state is read with the booking; the reason is shown to staff only. The "deposit
 * released" notice comes from Receivables' credited.v1 with origin deposit_release, once. Synthetic values.
 */
const TENANT = '0195f3a0-0000-7000-8000-000000000801';
const P = '0195f3a0-0000-7000-8000-000000000802';
const AMENITY = '0195f3a0-0000-7000-8000-000000000803';
const MEMBER = '0195f3a0-0000-7000-8000-0000000008b1';
const UNIT = '0195f3a0-0000-7000-8000-0000000008d1';
const BOOKING = '0195f3a0-0000-7000-8000-0000000008aa';
const ACCOUNT = '0195f3a0-0000-7000-8000-0000000008ac';
const PAYMENT = '0195f3a0-0000-7000-8000-0000000008f9';
const HEAD = '0195f3a0-0000-7000-8000-0000000008c1';
const ENTITY = '0195f3a0-0000-7000-8000-0000000008e1';
const NOW = new Date('2026-12-01T10:30:00Z');
const HOUR = 3_600_000;
/** Ended an hour before NOW. */
const START = new Date(NOW.getTime() - 3 * HOUR);
const END = new Date(NOW.getTime() - HOUR);
const META = { requestId: 'r1', ip: null, userAgent: null } as never;
const REASON = 'Broken chairs';

const actorWith = (role: Grant['role']): Actor => ({
  userId: '0195f3a0-0000-7000-8000-0000000008a1',
  sessionId: '0195f3a0-0000-7000-8000-0000000008a2',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: P,
  grants: [{ role, tenantId: TENANT, propertyId: role === 'TENANT_ADMIN' ? null : P } as Grant],
});
const manager = actorWith('PROPERTY_MANAGER');

const CHARGE: BookingChargeSnapshot = {
  chargeHeadId: HEAD,
  taxRateBp: 1800,
  hsnSac: '999652',
  lineDescription: 'Amenity booking',
  roundOffEnabled: true,
  collectingEntityId: ENTITY,
  feeMinor: 150_000n,
  taxMinor: 27_000n,
  depositMinor: 500_000n,
  roundOffMinor: 0n,
  totalMinor: 677_000n,
};

const booking = (status: BookingState, over: Partial<Booking> = {}): Booking => ({
  id: BOOKING,
  tenantId: TENANT,
  propertyId: P,
  amenityId: AMENITY,
  unitId: UNIT,
  memberId: MEMBER,
  startsAt: START,
  endsAt: END,
  blockedUntil: END,
  headCount: 1,
  exclusive: true,
  status,
  holdExpiresAt: null,
  feeMinor: 150_000n,
  taxMinor: 27_000n,
  depositMinor: 500_000n,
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
  version: 3,
  paymentOption: 'online',
  charge: CHARGE,
  pricedOn: '2026-12-01',
  ...over,
});

const paidRow: BookingPaymentRow = {
  id: '0195f3a0-0000-7000-8000-0000000008e9',
  bookingId: BOOKING,
  paymentId: PAYMENT,
  reservationId: null,
  accountId: ACCOUNT,
  amountMinor: 677_000n,
  source: 'online',
  outcome: 'confirmed',
  reason: null,
};

interface Probe {
  bookings: Booking[];
  rows: BookingPaymentRow[];
  deposits: BookingDepositRow[];
  outbox: { type: string; payload: Record<string, unknown> }[];
  audits: AuditEntry[];
  locks: string[];
  denials: number;
  flag: boolean;
  alerts: { name: string; attrs: Record<string, string> }[];
  completed: { status: number; body: unknown }[];
  /** F2: deposits alerted as undecided too long (booking ids), the metrics counted, the stored N per property. */
  marks: string[];
  metrics: { name: string; attrs: Record<string, string> }[];
  alertDays: Record<string, number>;
}

const newProbe = (over: Partial<Probe> = {}): Probe => ({
  bookings: [booking('confirmed')],
  rows: [paidRow],
  deposits: [],
  outbox: [],
  audits: [],
  locks: [],
  denials: 0,
  flag: true,
  alerts: [],
  completed: [],
  marks: [],
  metrics: [],
  alertDays: {},
  ...over,
});

function txOf(probe: Probe) {
  const find = (id: string) => probe.bookings.find((b) => b.id === id) ?? null;
  return {
    bookings: {
      get: async (id: string, opts: { forUpdate?: boolean } = {}) => {
        if (opts.forUpdate) probe.locks.push(`booking:${id}`);
        return find(id);
      },
    },
    payments: {
      forPayment: async () => null,
      ofBooking: async (id: string) => probe.rows.filter((r) => r.bookingId === id),
      insert: async () => undefined,
    },
    deposits: {
      ofBookings: async (ids: readonly string[]) => probe.deposits.filter((d) => ids.includes(d.bookingId)),
      insert: async (row: BookingDepositRow) => void probe.deposits.push(row),
    },
    idempotency: {
      claim: async () => ({ kind: 'claimed' }),
      complete: async (_c: unknown, result: { status: number; body: unknown }) => void probe.completed.push(result),
    },
    audit: { record: async (e: AuditEntry) => void probe.audits.push(e) },
    outbox: {
      append: async (e: { type: string; payload: Record<string, unknown> }) =>
        void probe.outbox.push({ type: e.type, payload: e.payload }),
    },
  };
}

function fakeDeps(probe: Probe, stored: { statusCode: number; requestHash: string; response: unknown } | null = null) {
  const tx = txOf(probe) as unknown as BookingsTx;
  let n = 0;
  return {
    uow: {
      run: async <T>(_s: unknown, fn: (t: BookingsTx) => Promise<T>) => fn(tx),
      storedIdempotency: async () => stored,
    },
    denials: { recordDenied: async () => void (probe.denials += 1) },
    ids: { next: () => `0195f3a0-0000-7000-8000-0000000009${String(n++).padStart(2, '0')}` },
    clock: { now: () => NOW },
    properties: {
      find: async (_t: string, id: string) => (id === P ? { timezone: 'Asia/Kolkata', hasUnits: true } : null),
    },
    modules: { isEnabled: async () => true },
    flags: { isEnabled: async (_t: string, key: string) => (key === 'bkg.deposit_release' ? probe.flag : true) },
    members: { memberIdForUser: async () => MEMBER },
    monitor: {
      count: () => undefined,
      alert: (name: string, attrs: Record<string, string>) => void probe.alerts.push({ name, attrs }),
    },
  } as unknown as BookingsDeps;
}

const svc = (probe: Probe, stored?: Parameters<typeof fakeDeps>[1]) =>
  new BookingDepositService(fakeDeps(probe, stored));
const input = (over: Partial<DepositReleaseInput> = {}): DepositReleaseInput => ({
  version: 3,
  releasedMinor: 500_000n,
  reason: null,
  idempotency: { key: 'k-dep', requestHash: 'h-dep' },
  ...over,
});
const released = (probe: Probe) => probe.outbox.filter((e) => e.type === 'bookings.deposit.released.v1');

describe('BKG-12 / OQ-220 staff release the deposit of an ended paid booking (flag bkg.deposit_release on)', () => {
  it('BKG-12: a release in full writes the deposit row, an audit row and deposit.released.v1 under the booking lock; the answer shows the deposit released', async () => {
    const probe = newProbe();
    const r = await svc(probe).release(manager, P, BOOKING, input(), META);
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(probe.locks).toEqual([`booking:${BOOKING}`]);
    expect(probe.deposits).toEqual([
      {
        id: '0195f3a0-0000-7000-8000-000000000900',
        tenantId: TENANT,
        propertyId: P,
        bookingId: BOOKING,
        accountId: ACCOUNT,
        state: 'released',
        heldMinor: 500_000n,
        releasedMinor: 500_000n,
        deductedMinor: 0n,
        reason: null,
        decidedBy: 'staff',
        decidedAt: NOW,
        decidedByUserId: manager.userId,
      },
    ]);
    expect(released(probe)).toEqual([
      {
        type: 'bookings.deposit.released.v1',
        payload: {
          bookingId: BOOKING,
          depositId: '0195f3a0-0000-7000-8000-000000000900',
          amenityId: AMENITY,
          memberId: MEMBER,
          accountId: ACCOUNT,
          state: 'released',
          heldMinor: '500000',
          releasedMinor: '500000',
          deductedMinor: '0',
          decidedBy: 'staff',
          version: 1,
        },
      },
    ]);
    expect(probe.audits).toHaveLength(1);
    expect(probe.audits[0]).toMatchObject({
      action: 'bookings.deposit.released',
      entityType: 'booking_deposit',
      entityId: '0195f3a0-0000-7000-8000-000000000900',
      tenantId: TENANT,
      propertyId: P,
      actorUserId: manager.userId,
      after: {
        bookingId: BOOKING,
        state: 'released',
        heldMinor: '500000',
        releasedMinor: '500000',
        deductedMinor: '0',
        decidedBy: 'staff',
        reasonLength: 0,
      },
    });
    if (r.ok) {
      expect(r.value.status).toBe(200);
      expect(r.value.body.deposit).toEqual({
        state: 'released',
        heldMinor: '500000',
        releasedMinor: '500000',
        deductedMinor: '0',
        decidedBy: 'staff',
        decidedAt: NOW.toISOString(),
        reason: null,
        mode: 'manual',
      });
    }
    expect(probe.completed).toHaveLength(1);
  });

  it('BKG-12 / ADR-0014: a part release keeps the reason on the deposit row; the audit row holds its length only and the event never carries it', async () => {
    const probe = newProbe();
    const r = await svc(probe).release(
      manager,
      P,
      BOOKING,
      input({ releasedMinor: 350_000n, reason: `  ${REASON} ` }),
      META,
    );
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(probe.deposits[0]).toMatchObject({
      state: 'partially_released',
      releasedMinor: 350_000n,
      deductedMinor: 150_000n,
      reason: REASON,
    });
    expect(probe.audits[0]?.after).toMatchObject({ state: 'partially_released', reasonLength: REASON.length });
    expect(JSON.stringify(probe.audits)).not.toContain('Broken');
    expect(JSON.stringify(probe.outbox)).not.toContain('Broken');
    expect(released(probe)[0]?.payload).toMatchObject({
      state: 'partially_released',
      releasedMinor: '350000',
      deductedMinor: '150000',
    });
    if (r.ok) expect(r.value.body.deposit).toMatchObject({ state: 'partially_released', reason: REASON });
  });

  it('BKG-12: a forfeiture is a release of 0 with a reason (state forfeited); the event still leaves with released 0', async () => {
    const probe = newProbe();
    const r = await svc(probe).release(manager, P, BOOKING, input({ releasedMinor: 0n, reason: REASON }), META);
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(probe.deposits[0]).toMatchObject({ state: 'forfeited', releasedMinor: 0n, deductedMinor: 500_000n });
    expect(released(probe)[0]?.payload).toMatchObject({
      state: 'forfeited',
      releasedMinor: '0',
      deductedMinor: '500000',
    });
  });

  it.each([
    ['a deduction without a reason', input({ releasedMinor: 350_000n }), 'VALIDATION_FAILED'],
    ['a blank reason', input({ releasedMinor: 350_000n, reason: '   ' }), 'VALIDATION_FAILED'],
    ['more than the deposit held', input({ releasedMinor: 500_001n }), 'DEPOSIT_RELEASE_EXCEEDS_HELD'],
    ['a stale version', input({ version: 2 }), 'VERSION_CONFLICT'],
  ])('BKG-12: %s is refused (%s) and nothing is written', async (_label, body, code) => {
    const probe = newProbe();
    const r = await svc(probe).release(manager, P, BOOKING, body, META);
    expect(!r.ok && r.error.code).toBe(code);
    expect(probe.deposits).toEqual([]);
    expect(probe.outbox).toEqual([]);
    expect(probe.audits).toEqual([]);
  });

  it.each([
    ['before the booking ends', booking('confirmed', { endsAt: new Date(NOW.getTime() + 1) }), 'booking_not_ended'],
    ['a cancelled booking', booking('cancelled'), 'deposit_not_releasable'],
    ['a rejected booking', booking('rejected'), 'deposit_not_releasable'],
    ['a booking still pending approval', booking('pending_approval'), 'deposit_not_releasable'],
    ['a free booking', booking('confirmed', { depositMinor: 0n, charge: null, paymentOption: null }), 'no_deposit'],
  ])('BKG-12: %s is 409 INVALID_STATE (%s) and nothing is written', async (_label, b, reason) => {
    const probe = newProbe({ bookings: [b] });
    const r = await svc(probe).release(manager, P, BOOKING, input(), META);
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
    expect(!r.ok && r.error.details).toEqual([expect.objectContaining({ entity: 'Booking', reason })]);
    expect(probe.deposits).toEqual([]);
    expect(probe.outbox).toEqual([]);
  });

  it('OQ-220: a deposit is decided once: a second release (another key) is 409 INVALID_STATE deposit_decided', async () => {
    const probe = newProbe();
    expect((await svc(probe).release(manager, P, BOOKING, input(), META)).ok).toBe(true);
    const again = await svc(probe).release(
      manager,
      P,
      BOOKING,
      input({ idempotency: { key: 'k-2', requestHash: 'h-2' } }),
      META,
    );
    expect(!again.ok && again.error.code).toBe('INVALID_STATE');
    expect(!again.ok && again.error.details).toEqual([expect.objectContaining({ reason: 'deposit_decided' })]);
    expect(probe.deposits).toHaveLength(1);
    expect(released(probe)).toHaveLength(1);
  });

  it('BR-BKG-09 / OQ-221: a no-show booking keeps its fee and its deposit is released by the same rule', async () => {
    const probe = newProbe({ bookings: [booking('no_show')] });
    const r = await svc(probe).release(
      manager,
      P,
      BOOKING,
      input({ releasedMinor: 400_000n, reason: 'No show' }),
      META,
    );
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(probe.deposits[0]).toMatchObject({ state: 'partially_released', releasedMinor: 400_000n });
    if (r.ok) expect(r.value.body).toMatchObject({ status: 'no_show', refundMinor: '0', feeMinor: '150000' });
  });

  it('BKG-12 / F7 pattern: a booking with no payment decision naming an account is refused (INVALID_STATE no_account) and alerted with ids only', async () => {
    const probe = newProbe({ rows: [] });
    const r = await svc(probe).release(manager, P, BOOKING, input(), META);
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
    expect(!r.ok && r.error.details).toEqual([expect.objectContaining({ reason: 'no_account' })]);
    expect(probe.alerts).toEqual([
      {
        name: BOOKING_DEPOSIT_RELEASE_WITHOUT_ACCOUNT_ALERT,
        attrs: { tenantId: TENANT, propertyId: P, bookingId: BOOKING },
      },
    ]);
    expect(probe.deposits).toEqual([]);
  });

  it('ADR-0007: a replay of the key answers the stored response and writes nothing; the same key with another body is IDEMPOTENCY_KEY_REUSED', async () => {
    const probe = newProbe();
    const body = { id: BOOKING, deposit: { state: 'released' } };
    const replay = await svc(probe, { statusCode: 200, requestHash: 'h-dep', response: body }).release(
      manager,
      P,
      BOOKING,
      input(),
      META,
    );
    expect(replay.ok && replay.value).toEqual({
      status: 200,
      body: { ...body, deposit: { ...body.deposit, mode: 'manual' } },
      replayed: true,
    });
    const reused = await svc(probe, { statusCode: 200, requestHash: 'other', response: body }).release(
      manager,
      P,
      BOOKING,
      input(),
      META,
    );
    expect(!reused.ok && reused.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(probe.outbox).toEqual([]);
  });
});

describe('BKG-12 / Q-12 the flag and who may release', () => {
  it('OQ-220: with bkg.deposit_release off the route is the P1 404 FEATURE_DISABLED (flag named), nothing written, no denial row', async () => {
    const probe = newProbe({ flag: false });
    const r = await svc(probe).release(manager, P, BOOKING, input(), META);
    expect(!r.ok && r.error.code).toBe('FEATURE_DISABLED');
    expect(!r.ok && r.error.details).toEqual([{ flag: 'bkg.deposit_release' }]);
    expect(probe.deposits).toEqual([]);
    expect(probe.outbox).toEqual([]);
    expect(probe.denials).toBe(0);
  });

  it.each(['TENANT_ADMIN', 'PROPERTY_MANAGER', 'FRONT_DESK'] as const)(
    'BKG-12 / section 4: %s (booking:update) may release',
    async (role) => {
      const probe = newProbe();
      const r = await svc(probe).release(actorWith(role), P, BOOKING, input(), META);
      expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    },
  );

  it.each(['ACCOUNTANT', 'AUDITOR', 'CONSUMER'] as const)(
    'BKG-12 / section 4: %s (no booking:update) is 403 FORBIDDEN and nothing is written',
    async (role) => {
      const probe = newProbe();
      const r = await svc(probe).release(actorWith(role), P, BOOKING, input(), META);
      expect(!r.ok && r.error.code).toBe('FORBIDDEN');
      expect(probe.deposits).toEqual([]);
      expect(probe.outbox).toEqual([]);
    },
  );

  it('BR-ACC-01: a booking of another property (or tenant) is an audited 404', async () => {
    const probe = newProbe({ bookings: [] });
    const r = await svc(probe).release(manager, P, BOOKING, input(), META);
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    expect(probe.denials).toBe(1);
    expect(probe.deposits).toEqual([]);
  });
});

function sweepJobs(probe: Probe, opts: { flags?: boolean; now?: Date; batchSize?: number; trace?: string[] } = {}) {
  const now = opts.now ?? NOW;
  const base = txOf(probe);
  // F8: oldest end first, then id; a cursor `after` (end, id) claims only rows past it (like the repository).
  const past = (b: Booking, after?: { endsAt: Date; id: string }) =>
    !after ||
    b.endsAt.getTime() > after.endsAt.getTime() ||
    (b.endsAt.getTime() === after.endsAt.getTime() && b.id > after.id);
  const tx = {
    ...base,
    depositSweep: {
      claimEnded: async (at: Date, limit: number, after?: { endsAt: Date; id: string }) =>
        probe.bookings
          .filter(
            (b) =>
              ['confirmed', 'checked_in', 'completed', 'no_show'].includes(b.status) &&
              (b.charge?.depositMinor ?? 0n) > 0n &&
              b.endsAt.getTime() <= at.getTime() &&
              past(b, after),
          )
          .sort((x, y) => x.endsAt.getTime() - y.endsAt.getTime() || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))
          .slice(0, limit)
          .map((b) => (probe.locks.push(`booking:${b.id}`), b)),
      // F2: every ended, undecided, not yet alerted deposit (the fake leaves the N-day rule to the application).
      undecidedPastDue: async (at: Date, defaultDays: number, limit: number) =>
        probe.bookings
          .filter(
            (b) =>
              b.endsAt.getTime() <= at.getTime() &&
              !probe.deposits.some((d) => d.bookingId === b.id) &&
              !probe.marks.includes(b.id),
          )
          .slice(0, limit)
          .map((b) => ({
            bookingId: b.id,
            propertyId: b.propertyId,
            endsAt: b.endsAt,
            alertDays: probe.alertDays[b.propertyId] ?? defaultDays,
          })),
      markUndecidedAlerted: async (rows: readonly { bookingId: string }[]) => {
        const fresh = rows.map((r) => r.bookingId).filter((id) => !probe.marks.includes(id));
        probe.marks.push(...fresh);
        return fresh;
      },
    },
  } as unknown as BookingJobTx;
  let n = 0;
  let open = 0;
  const deps: BookingJobsDeps = {
    uow: {
      run: async <T>(_t: string, fn: (t: BookingJobTx) => Promise<T>) => {
        opts.trace?.push('tx');
        open += 1;
        try {
          return await fn(tx);
        } finally {
          open -= 1;
        }
      },
    },
    clock: { now: () => now },
    ids: { next: () => `0195f3a0-0000-7000-8000-0000000007${String(n++).padStart(2, '0')}` as never },
    batchSize: opts.batchSize ?? 10,
    monitor: {
      count: (name: string, attrs: Record<string, string>) => void probe.metrics.push({ name, attrs }),
      alert: (name: string, attrs: Record<string, string>) => void probe.alerts.push({ name, attrs }),
    },
    ...(opts.flags === false
      ? {}
      : {
          flags: {
            isEnabled: async () => {
              opts.trace?.push(open > 0 ? 'flag-inside-tx' : 'flag');
              return probe.flag;
            },
          },
        }),
  };
  return new BookingScheduledJobs(deps);
}

describe('BKG-12 / OQ-220 the system sweep with bkg.deposit_release off', () => {
  const jobs = sweepJobs;

  it('OQ-220: flag off, an ended paid booking (simulated clock) has its whole deposit released by the system: row, audit (system) and the event', async () => {
    const probe = newProbe({ flag: false });
    const r = await jobs(probe).releaseEndedDepositBatch(TENANT);
    expect(r).toEqual({ outcome: { released: 1 }, more: false });
    expect(probe.deposits).toEqual([
      expect.objectContaining({
        state: 'released',
        releasedMinor: 500_000n,
        deductedMinor: 0n,
        reason: null,
        decidedBy: 'system',
        decidedAt: NOW,
        decidedByUserId: null,
        accountId: ACCOUNT,
      }),
    ]);
    expect(released(probe)[0]?.payload).toMatchObject({
      decidedBy: 'system',
      state: 'released',
      releasedMinor: '500000',
    });
    expect(probe.audits[0]).toMatchObject({
      action: 'bookings.deposit.released',
      actorKind: 'system',
      actorUserId: null,
    });
  });

  it('OQ-220: before the end (simulated clock) nothing is released; at the end it is', async () => {
    const probe = newProbe({ flag: false });
    expect((await jobs(probe, { now: new Date(END.getTime() - 1) }).releaseEndedDepositBatch(TENANT)).outcome).toEqual({
      released: 0,
    });
    expect((await jobs(probe, { now: END }).releaseEndedDepositBatch(TENANT)).outcome).toEqual({ released: 1 });
  });

  it('OQ-220: a deposit decided between the claim and the lock (staff, or another tick) is skipped, never released twice', async () => {
    const probe = newProbe({ flag: false });
    probe.deposits.push({
      id: '0195f3a0-0000-7000-8000-0000000006ff',
      tenantId: TENANT,
      propertyId: P,
      bookingId: BOOKING,
      accountId: ACCOUNT,
      state: 'forfeited',
      heldMinor: 500_000n,
      releasedMinor: 0n,
      deductedMinor: 500_000n,
      reason: REASON,
      decidedBy: 'staff',
      decidedAt: NOW,
      decidedByUserId: manager.userId,
    });
    expect((await jobs(probe).releaseEndedDepositBatch(TENANT)).outcome).toEqual({ released: 0 });
    expect(probe.outbox).toEqual([]);
  });

  it('OQ-220: flag on, the sweep releases nothing (staff decide); a sweep not wired with the flag reader does nothing', async () => {
    const on = newProbe({ flag: true });
    expect(await jobs(on).releaseEndedDepositBatch(TENANT)).toEqual({ outcome: { released: 0 }, more: false });
    const unwired = newProbe({ flag: false });
    expect(await jobs(unwired, { flags: false }).releaseEndedDepositBatch(TENANT)).toEqual({
      outcome: { released: 0 },
      more: false,
    });
    expect([...on.outbox, ...unwired.outbox]).toEqual([]);
  });

  it('OQ-220: a second tick finds the deposit decided and releases nothing (idempotent)', async () => {
    const probe = newProbe({ flag: false });
    await jobs(probe).releaseEndedDepositBatch(TENANT);
    expect((await jobs(probe).releaseEndedDepositBatch(TENANT)).outcome).toEqual({ released: 0 });
    expect(released(probe)).toHaveLength(1);
  });

  it('BR-BKG-09: a paid no-show (attendance tracked) has its deposit released in full by the sweep too; its fee is kept', async () => {
    const probe = newProbe({ flag: false, bookings: [booking('no_show')] });
    expect((await jobs(probe).releaseEndedDepositBatch(TENANT)).outcome).toEqual({ released: 1 });
    expect(probe.deposits[0]).toMatchObject({ releasedMinor: 500_000n, state: 'released' });
  });
});

describe('OQ-220 (arch m3 / m4, ct m7 / AB12) the sweep is not starved by stuck rows and reads the flag outside its transactions', () => {
  // Two ended paid bookings with no payment decision naming an account (stuck: alerted, never released) end before a releasable one.
  const stuck = (n: number): Booking =>
    booking('completed', {
      id: `0195f3a0-0000-7000-8000-0000000005a${n}`,
      endsAt: new Date(END.getTime() - (3 - n) * HOUR),
    });
  const stuckProbe = () => newProbe({ flag: false, bookings: [stuck(1), stuck(2), booking('confirmed')] });

  it('OQ-220 (AB12): a batch of `batchSize` stuck rows reports more (more is due.length === limit, not progress)', async () => {
    const probe = stuckProbe();
    const r = await sweepJobs(probe, { batchSize: 2 }).releaseEndedDepositBatch(TENANT);
    expect(r).toEqual({ outcome: { released: 0 }, more: true });
  });

  it('OQ-220 (arch m3): the sweep cursors past stuck rows, so the releasable deposit behind them is released in the same tick; each stuck row is alerted once', async () => {
    const probe = stuckProbe();
    const r = await sweepJobs(probe, { batchSize: 2 }).sweepDeposits(TENANT);
    expect(r).toMatchObject({ released: 1 });
    expect(probe.deposits.map((d) => d.bookingId)).toEqual([BOOKING]);
    expect(
      probe.alerts
        .filter((a) => a.name === BOOKING_DEPOSIT_RELEASE_WITHOUT_ACCOUNT_ALERT)
        .map((a) => a.attrs.bookingId),
    ).toEqual([stuck(1).id, stuck(2).id]);
  });

  it('OQ-220 (arch m4): the flag is read once, before any job transaction opens, and never inside one', async () => {
    const trace: string[] = [];
    await sweepJobs(stuckProbe(), { batchSize: 2, trace }).sweepDeposits(TENANT);
    expect(trace[0]).toBe('flag');
    expect(trace.filter((t) => t.startsWith('flag'))).toEqual(['flag']);
    expect(trace.filter((t) => t === 'tx').length).toBeGreaterThanOrEqual(2);
  });

  it('OQ-220: flag on, or not wired, the sweep releases nothing', async () => {
    const on = newProbe({ flag: true });
    expect(await sweepJobs(on).sweepDeposits(TENANT)).toMatchObject({ released: 0 });
    const unwired = newProbe({ flag: false });
    expect(await sweepJobs(unwired, { flags: false }).sweepDeposits(TENANT)).toMatchObject({ released: 0 });
    expect([...on.deposits, ...unwired.deposits]).toEqual([]);
  });
});

describe('OQ-300 (owner ruling R35) with bkg.deposit_release on, deposits undecided longer than N days after the end are alerted, never released', () => {
  const DAY = 86_400_000;
  const P2 = '0195f3a0-0000-7000-8000-000000000812';
  const B2 = '0195f3a0-0000-7000-8000-0000000008ab';
  const B3 = '0195f3a0-0000-7000-8000-0000000008ad';
  const after = (days: number) => new Date(END.getTime() + days * DAY);
  const undecided = (probe: Probe) => probe.alerts.filter((a) => a.name === BOOKING_DEPOSIT_UNDECIDED_ALERT);

  it.each([
    [29, 0],
    [30, 0],
    [31, 1],
  ])(
    'OQ-300: N = 30 (the default), %i days after the end (simulated clock): %i alert(s); nothing released',
    async (days, n) => {
      const probe = newProbe({ flag: true });
      const r = await sweepJobs(probe, { now: after(days) }).sweepDeposits(TENANT);
      expect(r).toMatchObject({ released: 0, undecidedAlerted: n });
      expect(undecided(probe)).toEqual(
        n === 0 ? [] : [{ name: 'bookings_deposit_undecided', attrs: { tenantId: TENANT, propertyId: P, count: '1' } }],
      );
      expect(probe.metrics.filter((m) => m.name === BOOKING_DEPOSIT_UNDECIDED_ALERT)).toHaveLength(n);
      expect([probe.deposits, probe.outbox]).toEqual([[], []]);
    },
  );

  it('OQ-300: each deposit is alerted once (no alert storm): later ticks stay quiet while it stays undecided', async () => {
    const probe = newProbe({ flag: true });
    await sweepJobs(probe, { now: after(31) }).sweepDeposits(TENANT);
    await sweepJobs(probe, { now: after(32) }).sweepDeposits(TENANT);
    await sweepJobs(probe, { now: after(90) }).sweepDeposits(TENANT);
    expect(undecided(probe)).toHaveLength(1);
    expect(probe.marks).toEqual([BOOKING]);
    expect(probe.deposits).toEqual([]);
  });

  it("OQ-300: N is the property's stored value; one alert per property per tick carries the count of newly overdue deposits (ids and counts only)", async () => {
    const probe = newProbe({
      flag: true,
      alertDays: { [P2]: 5 },
      bookings: [
        booking('confirmed'),
        booking('completed', { id: B2, propertyId: P2 }),
        booking('no_show', { id: B3, propertyId: P2 }),
      ],
    });
    const r = await sweepJobs(probe, { now: after(6) }).sweepDeposits(TENANT);
    expect(r).toMatchObject({ released: 0, undecidedAlerted: 2 });
    expect(undecided(probe)).toEqual([
      { name: 'bookings_deposit_undecided', attrs: { tenantId: TENANT, propertyId: P2, count: '2' } },
    ]);
    expect([...probe.marks].sort()).toEqual([B2, B3].sort());
  });

  it('OQ-300: with the flag off the sweep releases as before and raises no undecided alert', async () => {
    const probe = newProbe({ flag: false });
    expect(await sweepJobs(probe, { now: after(31) }).sweepDeposits(TENANT)).toMatchObject({
      released: 1,
      undecidedAlerted: 0,
    });
    expect(undecided(probe)).toEqual([]);
  });
});

describe('BKG-12 reads: the deposit state, the reason to staff only', () => {
  const decision: BookingDepositRow = {
    id: '0195f3a0-0000-7000-8000-0000000006fe',
    tenantId: TENANT,
    propertyId: P,
    bookingId: BOOKING,
    accountId: ACCOUNT,
    state: 'partially_released',
    heldMinor: 500_000n,
    releasedMinor: 350_000n,
    deductedMinor: 150_000n,
    reason: REASON,
    decidedBy: 'staff',
    decidedAt: NOW,
    decidedByUserId: manager.userId,
  };

  it('BKG-12: staff see the decision with its reason; a consumer (and /me) sees the decision without the reason', () => {
    const b = booking('completed');
    expect(depositView(b, decision, { staff: true })).toEqual({
      state: 'partially_released',
      heldMinor: '500000',
      releasedMinor: '350000',
      deductedMinor: '150000',
      decidedBy: 'staff',
      decidedAt: NOW.toISOString(),
      reason: REASON,
    });
    const mine = depositView(b, decision, { staff: false });
    expect(mine).not.toHaveProperty('reason');
    expect(JSON.stringify(mine)).not.toContain('Broken');
  });

  it.each([
    ['confirmed', 'held'],
    ['checked_in', 'held'],
    ['completed', 'held'],
    ['no_show', 'held'],
    ['pending_approval', 'held'],
    ['cancelled', 'refunded'],
    ['rejected', 'refunded'],
    ['held', 'not_taken'],
    ['expired', 'not_taken'],
  ] as const)('BKG-12: undecided, a %s booking shows its deposit as %s', (status, state) => {
    expect(depositView(booking(status), null, { staff: true })).toEqual({
      state,
      heldMinor: '500000',
      releasedMinor: null,
      deductedMinor: null,
      decidedBy: null,
      decidedAt: null,
      reason: null,
    });
  });

  it('BKG-12: a booking without a deposit has no deposit view', () => {
    expect(depositView(booking('confirmed', { charge: null, depositMinor: 0n }), null, { staff: true })).toBeNull();
    expect(toBookingDto(booking('confirmed'))).not.toHaveProperty('deposit');
  });
});

describe('BKG-10 / BKG-12 the "deposit released" notice from credited.v1 (origin deposit_release)', () => {
  function decider(probe: Probe) {
    const inbox = new Set<string>();
    const sent: Record<string, unknown>[] = [];
    const base = txOf(probe);
    const d = new BookingPaymentDecider({
      uow: {
        run: async <T>(_s: unknown, fn: (t: BookingsTx) => Promise<T>) =>
          fn({
            ...base,
            inbox: {
              seen: async (c: string, id: string) => inbox.has(`${c}:${id}`),
              record: async (c: string, id: string) => void inbox.add(`${c}:${id}`),
            },
            // I7 slice 3 (OQ-342): notices are requested through the unit of work.
            notifications: { request: async (m: Record<string, unknown>) => void sent.push(m) },
          } as unknown as BookingsTx),
      },
      ids: { next: () => 'x' },
      clock: { now: () => NOW },
    } as never);
    return { d, inbox, sent };
  }
  /** The booking's deposit (the fixture's depositMinor), the held amount when no decision row exists (R23 / OQ-370). */
  const DEPOSIT_HELD = '500000';
  const credited = (
    origin: 'deposit_release' | 'booking_refund',
    eventId = '0195f3a0-0000-7000-8000-0000000008ee',
  ) => ({
    eventId,
    tenantId: TENANT,
    propertyId: P,
    payload: {
      bookingId: BOOKING,
      accountId: ACCOUNT,
      invoiceId: '0195f3a0-0000-7000-8000-0000000008c9',
      creditId: '0195f3a0-0000-7000-8000-0000000008cd',
      origin,
      requestedMinor: '350000',
      creditedMinor: '350000',
      appliedMinor: '0',
      creditedOn: '2026-12-01',
    },
  });

  it('BKG-10: the member is told once (the bookings inbox dedupes; the event id is the idempotency key), ids and paise only', async () => {
    const { d, inbox, sent } = decider(newProbe());
    const e = credited('deposit_release');
    expect(await d.notifyDepositReleased(e)).toBe('sent');
    expect(await d.notifyDepositReleased(e)).toBe('duplicate');
    expect(sent).toEqual([
      {
        tenantId: TENANT,
        propertyId: P,
        recipient: { memberId: MEMBER },
        templateKey: 'booking.deposit_released',
        // A15 (R23 / OQ-370): with no decision row, held comes from the booking deposit and deducted = held - credited.
        data: {
          bookingId: BOOKING,
          requestedMinor: '350000',
          creditedMinor: '350000',
          appliedMinor: '0',
          heldMinor: DEPOSIT_HELD,
          deductedMinor: (BigInt(DEPOSIT_HELD) - 350000n).toString(),
        },
        idempotencyKey: e.eventId,
      },
    ]);
    expect([...inbox]).toEqual([`${BOOKING_DEPOSIT_NOTICE_CONSUMER}:${e.eventId}`]);
    expect(BOOKING_DEPOSIT_NOTICE_CONSUMER).not.toBe(BOOKING_REFUND_NOTICE_CONSUMER);
  });

  it("OQ-296: the notice data adds the decision's held and deducted amounts (from the booking read, the event unchanged), so a partial release can say what was kept; paise only, never the reason", async () => {
    const probe = newProbe();
    probe.deposits.push({
      id: '0195f3a0-0000-7000-8000-0000000006fe',
      tenantId: TENANT,
      propertyId: P,
      bookingId: BOOKING,
      accountId: ACCOUNT,
      state: 'partially_released',
      heldMinor: 500_000n,
      releasedMinor: 350_000n,
      deductedMinor: 150_000n,
      reason: REASON,
      decidedBy: 'staff',
      decidedAt: NOW,
      decidedByUserId: manager.userId,
    });
    const { d, sent } = decider(probe);
    expect(await d.notifyDepositReleased(credited('deposit_release'))).toBe('sent');
    expect(sent.map((m) => m.data)).toEqual([
      {
        bookingId: BOOKING,
        requestedMinor: '350000',
        creditedMinor: '350000',
        appliedMinor: '0',
        heldMinor: '500000',
        deductedMinor: '150000',
      },
    ]);
    expect(JSON.stringify(sent)).not.toContain(REASON);
  });

  it('BKG-10: a booking refund credit is not a deposit notice (skipped, recorded once)', async () => {
    const { d, sent } = decider(newProbe());
    expect(await d.notifyDepositReleased(credited('booking_refund'))).toBe('skipped');
    expect(sent).toEqual([]);
  });

  // I6 slice 8 decision (BKG-10, BKG-12): a forfeiture credits nothing, so Receivables emits no credited.v1; the member is told
  // from the bookings decision itself (deposit.released.v1, state forfeited). Ids and paise only, never the reason.
  const decision = (
    state: 'released' | 'partially_released' | 'forfeited',
    eventId = '0195f3a0-0000-7000-8000-0000000008ef',
  ) => ({
    eventId,
    tenantId: TENANT,
    propertyId: P,
    payload: {
      bookingId: BOOKING,
      depositId: '0195f3a0-0000-7000-8000-0000000008d1',
      amenityId: '0195f3a0-0000-7000-8000-0000000008d2',
      memberId: MEMBER,
      accountId: ACCOUNT,
      state,
      heldMinor: '500000',
      releasedMinor: state === 'forfeited' ? '0' : state === 'released' ? '500000' : '350000',
      deductedMinor: state === 'forfeited' ? '500000' : state === 'released' ? '0' : '150000',
      decidedBy: 'staff' as const,
      version: 1,
    },
  });

  it('BKG-10 / BKG-12: a forfeited deposit is told to the member once, from the decision (no credit follows), ids and paise only', async () => {
    const { d, inbox, sent } = decider(newProbe());
    const e = decision('forfeited');
    expect(await d.notifyDepositForfeited(e)).toBe('sent');
    expect(await d.notifyDepositForfeited(e)).toBe('duplicate');
    expect(sent).toEqual([
      {
        tenantId: TENANT,
        propertyId: P,
        recipient: { memberId: MEMBER },
        templateKey: 'booking.deposit_forfeited',
        // A15 (R23 / OQ-370): the forfeiture names what was released too (held - deducted, '0' when fully forfeited).
        data: { bookingId: BOOKING, heldMinor: '500000', deductedMinor: '500000', creditedMinor: '0' },
        idempotencyKey: e.eventId,
      },
    ]);
    expect([...inbox]).toEqual([`${BOOKING_DEPOSIT_FORFEIT_NOTICE_CONSUMER}:${e.eventId}`]);
    expect(BOOKING_DEPOSIT_FORFEIT_NOTICE_CONSUMER).not.toBe(BOOKING_DEPOSIT_NOTICE_CONSUMER);
  });

  it('BKG-10: a release in full or in part is not a forfeiture notice (its credited.v1 tells the member): skipped, recorded once', async () => {
    const { d, inbox, sent } = decider(newProbe());
    expect(await d.notifyDepositForfeited(decision('released', '0195f3a0-0000-7000-8000-0000000008f1'))).toBe(
      'skipped',
    );
    expect(await d.notifyDepositForfeited(decision('partially_released', '0195f3a0-0000-7000-8000-0000000008f2'))).toBe(
      'skipped',
    );
    expect(sent).toEqual([]);
    expect(inbox.size).toBe(2);
  });
});

describe('OQ-299 (owner ruling R34) only the property manager and the tenant admin deduct or forfeit', () => {
  const cases = [
    ['full', input({ releasedMinor: 500_000n }), 'released'],
    ['partial', input({ releasedMinor: 350_000n, reason: REASON }), 'partially_released'],
    ['forfeit', input({ releasedMinor: 0n, reason: REASON }), 'forfeited'],
  ] as const;
  const roles = ['TENANT_ADMIN', 'PROPERTY_MANAGER', 'FRONT_DESK'] as const;
  const table = roles.flatMap((role) => cases.map(([kind, body, state]) => ({ role, kind, body, state })));

  it.each(table)('OQ-299 / BKG-12: $role, $kind release', async ({ role, kind, body, state }) => {
    const probe = newProbe();
    const r = await svc(probe).release(actorWith(role), P, BOOKING, body, META);
    if (role === 'FRONT_DESK' && kind !== 'full') {
      expect(!r.ok && r.error.code).toBe('FORBIDDEN');
      expect(!r.ok && r.error.details).toEqual([{ permission: 'booking.deposit_deduction:update' }]);
      expect(probe.deposits).toEqual([]);
      expect(probe.outbox).toEqual([]);
      expect(probe.audits).toEqual([]);
      expect(probe.completed).toEqual([]);
      expect(probe.denials).toBe(0);
      return;
    }
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(probe.deposits).toEqual([expect.objectContaining({ state })]);
    expect(released(probe)).toHaveLength(1);
  });
});

describe('ADR-0007 (ct m3) a replay answers the first decision even after the flag turned off', () => {
  it('ADR-0007 / OQ-220: with bkg.deposit_release now off, the same key and body answer the stored first result; without a stored answer it is 404 FEATURE_DISABLED', async () => {
    const stored = { statusCode: 200, requestHash: 'h-dep', response: { id: BOOKING, replay: true } };
    const probe = newProbe({ flag: false });
    const r = await svc(probe, stored).release(manager, P, BOOKING, input(), META);
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    if (r.ok) expect(r.value).toEqual({ status: 200, body: { id: BOOKING, replay: true }, replayed: true });
    const fresh = await svc(newProbe({ flag: false })).release(manager, P, BOOKING, input(), META);
    expect(!fresh.ok && fresh.error.code).toBe('FEATURE_DISABLED');
    expect(probe.deposits).toEqual([]);
  });
});

describe('R40 / OQ-313 (I6 slice 10 fix) the deposit decision stores its release mode with its first answer', () => {
  it('R40: the answer stored for the key carries deposit.mode (manual, the flag on), written inside the decision transaction', async () => {
    const probe = newProbe();
    const r = await svc(probe).release(manager, P, BOOKING, input(), META);
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(probe.completed).toHaveLength(1);
    expect((probe.completed[0]!.body as { deposit: { mode?: string } }).deposit.mode).toBe('manual');
  });

  it('R40 / ADR-0007: a replay after the flag was turned off answers the stored body unchanged (the stored mode, not the mode now)', async () => {
    const body = { id: BOOKING, deposit: { state: 'released', mode: 'manual' } };
    const replay = await svc(newProbe({ flag: false }), {
      statusCode: 200,
      requestHash: 'h-dep',
      response: body,
    }).release(manager, P, BOOKING, input(), META);
    expect(replay.ok && replay.value).toEqual({ status: 200, body, replayed: true });
  });
});
