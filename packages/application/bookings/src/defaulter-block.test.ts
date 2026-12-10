import { createHash } from 'node:crypto';
import {
  createAmenity,
  type Amenity,
  type Booking,
  type PriceTable,
  type WeeklyWindow,
} from '@propsquare/domain-bookings';
import { ok, type Actor, type Grant } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { BookingService } from './booking-service';
import type { BookingChargeQuote, BookingStanding, BookingStandingAnswer, BookingsDeps, BookingsTx } from './ports';
import { SlotService } from './slot-service';

/**
 * I6 slice 7 application (BR-BKG-06, AMN-05, OQ-20, OQ-219, ADR-0005, ADR-0007, ADR-0008). At creation only, when the amenity's
 * block is on, Bookings asks Receivables' published AccountStanding query (batched, once per creation, outside every bookings
 * transaction) for the booking's account (the unit's, or the member's in a property without units; OQ-20) on the property-local
 * day of the injected clock. The domain decides: overdue by more than the amenity's N days blocks.
 *
 * - Consumer: 422 BOOKING_DEFAULTER_BLOCKED (days overdue only), nothing written; a failing or slow query is refused fail closed
 *   with the same code and the detail `standing_unavailable`. A consumer naming `defaulterOverrideReason` is 403 FORBIDDEN.
 * - Staff: refused the same way unless `defaulterOverrideReason` is given; with it the booking proceeds, the reason is stored on
 *   it and an audit row names the actor, the request, the account and the days overdue. A reason without a block is ignored.
 *   Staff may override a failing query too.
 * - The quote shows `defaulter` while the block is on; staff reads show the stored reason, consumer reads never.
 * Synthetic values.
 */
const TENANT = '0195f3a0-0000-7000-8000-000000000001';
const P = '0195f3a0-0000-7000-8000-000000000002';
const AMENITY = '0195f3a0-0000-7000-8000-000000000003';
const MEMBER = '0195f3a0-0000-7000-8000-0000000007b1';
const UNIT = '0195f3a0-0000-7000-8000-0000000007d1';
const BOOKING = '0195f3a0-0000-7000-8000-0000000007aa';
const ACCOUNT = '0195f3a0-0000-7000-8000-0000000007ac';
const HEAD = '0195f3a0-0000-7000-8000-0000000007c1';
const ENTITY = '0195f3a0-0000-7000-8000-0000000007e1';
// 01:30 IST on 2 December: the property day is 2026-12-02 although the UTC day is 1 December.
const NOW = new Date('2026-12-01T20:00:00Z');
const TODAY = '2026-12-02';
const SLOT_9 = new Date('2026-12-07T03:30:00Z');
const META = { requestId: 'req-s7', ip: null, userAgent: null } as never;
const REASON = 'Dues settled at the front desk today';

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const actorWith = (role: Grant['role']): Actor => ({
  userId: '0195f3a0-0000-7000-8000-0000000007f1',
  sessionId: '0195f3a0-0000-7000-8000-0000000007f2',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: P,
  grants: [{ role, tenantId: TENANT, propertyId: P } as Grant],
});
const staff = actorWith('FRONT_DESK');
const consumer = actorWith('CONSUMER');

const amenityOf = (block: boolean, days = 60, approval = false): Amenity => {
  const r = createAmenity(
    { name: 'Party Hall', category: 'Hall', mode: 'exclusive', slotMinutes: 60 },
    { id: AMENITY, tenantId: TENANT, propertyId: P },
  );
  if (!r.ok) throw new Error('fixture');
  return {
    ...r.value,
    status: 'active',
    ...(approval ? { approvalMode: 'staff_approval' as const } : {}),
    eligibility: { ...r.value.eligibility, blockDefaulters: block, defaulterDays: days },
  };
};
const WINDOWS: WeeklyWindow[] = [{ weekday: 1, openMinute: 9 * 60, closeMinute: 13 * 60 }];
const PAID: PriceTable = {
  basis: 'per_slot',
  standardMinor: 100_000n,
  peak: null,
  weekendMinor: null,
  depositMinor: 0n,
  currency: 'INR',
  chargeHeadId: HEAD,
};
const PRICED: BookingChargeQuote = {
  chargeHeadId: HEAD,
  taxRateBp: 1800,
  collectingEntityId: ENTITY,
  fee: {
    amountMinor: 100_000n,
    taxMinor: 18_000n,
    cgstMinor: 9_000n,
    sgstMinor: 9_000n,
    hsnSac: '999652',
    description: 'Amenity booking',
  },
  depositMinor: 0n,
  subtotalMinor: 100_000n,
  taxMinor: 18_000n,
  roundOffEnabled: false,
  roundOffMinor: 0n,
  totalMinor: 118_000n,
  currency: 'INR',
};

/**
 * The standing Receivables answers: the account's oldest overdue due date (null when nothing is overdue); `throws` an error,
 * `times-out` a TimeoutError of the read itself (the database's statement or lock timeout), `hangs` (the deadline answers), or
 * `empty` (an answer without the party asked for).
 */
type StandingMode = { due: string | null } | 'throws' | 'times-out' | 'hangs' | 'empty';

interface Probe {
  open: boolean;
  bookings: Booking[];
  audits: { action: string; actorUserId: string | null; meta: unknown; entityId: string; after: unknown }[];
  outbox: { type: string; payload: Record<string, unknown> }[];
  standingCalls: Parameters<BookingStanding['forParties']>[0][];
  standing: StandingMode;
  replay: { requestHash: string; statusCode: number; response: unknown } | null;
  /** F2: what the BookingsMonitor was told (metric or alert name and its attributes). */
  counts: { metric: string; attrs: Record<string, string> }[];
  alerts: { name: string; attrs: Record<string, string> }[];
  /** F2: the bounds the deadline was asked to apply. */
  deadlines: number[];
}

const newProbe = (standing: StandingMode = { due: null }, over: Partial<Probe> = {}): Probe => ({
  open: false,
  bookings: [],
  audits: [],
  outbox: [],
  standingCalls: [],
  standing,
  replay: null,
  counts: [],
  alerts: [],
  deadlines: [],
  ...over,
});

/** A TimeoutError, as the composition's deadline and the database's statement or lock timeout raise it. */
const timeoutError = () => Object.assign(new Error('timed out'), { name: 'TimeoutError' });

function fakeDeps(
  probe: Probe,
  opts: {
    block?: boolean;
    days?: number;
    paid?: boolean;
    hasUnits?: boolean;
    /** F10: the block as the read before the transaction sees it, when it differs from the amenity as locked. */
    blockAtRead?: boolean;
    approval?: boolean;
    /** F5: what residency answers about the member staff name (default: an active member occupying the unit). */
    eligibility?: 'member' | 'no-member' | 'not-occupant';
    /** F12 (OQ-289): whether billing is switched on for the property (default on). */
    billing?: boolean;
  } = {},
): BookingsDeps {
  const locked = amenityOf(opts.block ?? true, opts.days ?? 60, opts.approval ?? false);
  const atRead = opts.blockAtRead === undefined ? locked : amenityOf(opts.blockAtRead, opts.days ?? 60, opts.approval);
  const tx = {
    amenities: {
      get: async (id: string, o?: { forUpdate?: boolean }) =>
        id === AMENITY ? (o?.forUpdate ? locked : atRead) : null,
    },
    schedules: { list: async () => WINDOWS },
    blackouts: { list: async () => [] },
    prices: { get: async () => (opts.paid ? PAID : null) },
    policies: { get: async () => null },
    settings: { get: async () => null },
    bookings: {
      overlapping: async () => [],
      expireStaleHolds: async () => [],
      lock: async () => undefined,
      limitUsage: async () => ({ unitActive: 0, memberActive: 0, memberMinutesByWeek: new Map() }),
      insert: async (b: Booking) => {
        probe.bookings.push(b);
      },
      addReminders: async () => undefined,
      get: async (id: string) => probe.bookings.find((b) => b.id === id) ?? null,
      list: async () => ({ items: [...probe.bookings], nextCursor: null }),
    },
    idempotency: { claim: async () => ({ kind: 'proceed' }), complete: async () => undefined },
    audit: {
      record: async (e: Probe['audits'][number]) => {
        probe.audits.push(e);
      },
    },
    outbox: {
      append: async (e: { type: string; payload: Record<string, unknown> }) => {
        probe.outbox.push({ type: e.type, payload: e.payload });
      },
    },
  } as unknown as BookingsTx;
  // F9: the port answers only what Bookings uses: the party, its account and the oldest overdue due date.
  const answer = (input: Parameters<BookingStanding['forParties']>[0]): BookingStandingAnswer[] =>
    input.parties.map((party) => {
      const due = typeof probe.standing === 'object' ? probe.standing.due : null;
      return { party, accountId: ACCOUNT, oldestOverdueDueDate: due as never };
    });
  const standing: BookingStanding = {
    forParties: async (input) => {
      if (probe.open) throw new Error('the standing query was called while a bookings transaction is open');
      probe.standingCalls.push(input);
      if (probe.standing === 'throws') throw new Error('receivables unavailable');
      if (probe.standing === 'times-out') throw timeoutError();
      if (probe.standing === 'hangs') return new Promise<never>(() => undefined);
      if (probe.standing === 'empty') return [];
      return answer(input);
    },
  };
  const eligibility = opts.eligibility ?? 'member';
  return {
    uow: {
      run: async <T>(_scope: unknown, fn: (t: BookingsTx) => Promise<T>): Promise<T> => {
        probe.open = true;
        try {
          return await fn(tx);
        } finally {
          probe.open = false;
        }
      },
      storedIdempotency: async () => probe.replay,
    },
    denials: { recordDenied: async () => undefined },
    ids: { next: () => BOOKING },
    clock: { now: () => NOW },
    properties: { find: async () => ({ timezone: 'Asia/Kolkata', hasUnits: opts.hasUnits ?? true }) },
    modules: {
      isEnabled: async (_t: string, _p: string, m: string) => (m === 'billing' ? (opts.billing ?? true) : true),
    },
    flags: { isEnabled: async () => true },
    digest: { sha256Hex: sha },
    members: {
      memberIdForUser: async () => MEMBER,
      bookingEligibility: async (i: { unitId: string | null }) =>
        eligibility === 'no-member'
          ? null
          : {
              memberId: MEMBER,
              memberStatus: 'active' as const,
              occupancy:
                opts.hasUnits === false || i.unitId === null || eligibility === 'not-occupant'
                  ? null
                  : { type: 'owner' as const, isPrimary: true },
            },
    },
    charges: {
      price: async () => ok(PRICED),
      usableChargeHeads: async (_t: string, _p: string, ids: readonly string[]) => new Set(ids),
    },
    credit: { usable: async () => [] },
    standing,
    standingTimeoutMs: 25,
    // The composition root's time bound, as a test double with a real timer: it rejects with a TimeoutError.
    deadline: {
      within: <T>(work: Promise<T>, ms: number) => {
        probe.deadlines.push(ms);
        return Promise.race([work, new Promise<T>((_, reject) => setTimeout(() => reject(timeoutError()), ms))]);
      },
    },
    monitor: {
      count: (metric: string, attrs: Record<string, string>) => probe.counts.push({ metric, attrs: { ...attrs } }),
      alert: (name: string, attrs: Record<string, string>) => probe.alerts.push({ name, attrs: { ...attrs } }),
    },
  } as unknown as BookingsDeps;
}

type Opts = Parameters<typeof fakeDeps>[1];

const termsHash = async (opts: Opts = {}) => {
  const r = await new SlotService(fakeDeps(newProbe(), opts)).quote(
    staff,
    P,
    { amenityId: AMENITY, startsAt: [SLOT_9], headCount: 1 },
    META,
  );
  if (!r.ok) throw new Error(`quote fixture ${r.error.code}`);
  return r.value.termsHash;
};

const create = async (probe: Probe, actor: Actor, over: Record<string, unknown> = {}, opts: Opts = {}) =>
  new BookingService(fakeDeps(probe, opts)).create(
    actor,
    P,
    {
      amenityId: AMENITY,
      startsAt: [SLOT_9],
      headCount: 1,
      unitId: opts.hasUnits === false ? null : UNIT,
      memberId: actor === consumer ? null : MEMBER,
      acceptedTermsHash: await termsHash(opts),
      paymentOption: opts.paid ? 'online' : null,
      idempotency: { key: 'k-s7', requestHash: 'h-s7' },
      ...over,
    } as never,
    META,
  );

describe('BR-BKG-06 / AMN-05 the consumer is blocked at creation (free and paid)', () => {
  it('BR-BKG-06: overdue by N + 1 days (61 of 60) is 422 BOOKING_DEFAULTER_BLOCKED with the days only; nothing written', async () => {
    const probe = newProbe({ due: '2026-10-02' });
    const r = await create(probe, consumer);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('BOOKING_DEFAULTER_BLOCKED');
      expect(r.error.details).toEqual([{ field: 'reason', code: 'account_overdue', daysOverdue: 61 }]);
      // ADR-0008: no amount, no invoice number, no account id in the refusal.
      expect(JSON.stringify(r.error)).not.toMatch(/118000|Minor|INV|accountId/);
    }
    expect(probe.bookings).toEqual([]);
    expect(probe.outbox).toEqual([]);
    expect(probe.audits).toEqual([]);
  });

  it('BR-BKG-06: overdue by exactly N days (60 of 60) is allowed', async () => {
    const probe = newProbe({ due: '2026-10-03' });
    const r = await create(probe, consumer);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(probe.bookings.length).toBe(1);
    expect('defaulterOverrideReason' in probe.bookings[0]!).toBe(false);
  });

  it('BR-BKG-06: a paid amenity (online hold) is blocked the same way before any hold', async () => {
    const probe = newProbe({ due: '2026-09-01' });
    const r = await create(probe, consumer, {}, { paid: true });
    expect(!r.ok && r.error.code).toBe('BOOKING_DEFAULTER_BLOCKED');
    expect(probe.bookings).toEqual([]);
  });

  it('AMN-05: with the block off the standing is never asked and the booking is made', async () => {
    const probe = newProbe({ due: '2025-01-01' });
    const r = await create(probe, consumer, {}, { block: false });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(probe.standingCalls).toEqual([]);
  });

  it('BR-BKG-06 / ADR-0005: the batched query is called once per creation, outside the transaction, for the unit on the property day', async () => {
    const probe = newProbe({ due: null });
    expect((await create(probe, consumer)).ok).toBe(true);
    expect(probe.standingCalls).toEqual([
      { tenantId: TENANT, propertyId: P, parties: [{ kind: 'unit', id: UNIT }], today: TODAY },
    ]);
  });

  it('OQ-20: in a property without units the member account is checked', async () => {
    const probe = newProbe({ due: '2026-08-01' });
    const r = await create(probe, consumer, {}, { hasUnits: false });
    expect(!r.ok && r.error.code).toBe('BOOKING_DEFAULTER_BLOCKED');
    expect(probe.standingCalls[0]!.parties).toEqual([{ kind: 'member', id: MEMBER }]);
  });

  it.each(['throws', 'hangs'] as const)(
    'OQ-219: fail closed: a query that %s refuses the consumer with standing_unavailable; nothing written',
    async (mode) => {
      const probe = newProbe(mode);
      const r = await create(probe, consumer);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe('BOOKING_DEFAULTER_BLOCKED');
        expect(r.error.details).toEqual([{ field: 'reason', code: 'standing_unavailable' }]);
      }
      expect(probe.bookings).toEqual([]);
    },
  );

  it.each([
    ['throws', 'error'],
    ['times-out', 'timeout'],
    ['hangs', 'timeout'],
    ['empty', 'error'],
  ] as const)(
    'F2 / NFR-13 / OQ-219: a standing that %s is never silent: counted (bookings_defaulter_standing_unavailable_total, reason %s) and alerted with ids only',
    async (mode, reason) => {
      const probe = newProbe(mode);
      const r = await create(probe, consumer);
      expect(!r.ok && r.error.details).toEqual([{ field: 'reason', code: 'standing_unavailable' }]);
      const attrs = { tenantId: TENANT, propertyId: P, amenityId: AMENITY, operation: 'create', reason };
      expect(probe.counts).toEqual([{ metric: 'bookings_defaulter_standing_unavailable_total', attrs }]);
      expect(probe.alerts).toEqual([{ name: 'bookings_defaulter_standing_unavailable', attrs }]);
    },
  );

  it('F2 / OQ-219: the read is bounded by the deadline the composition binds, for the configured time', async () => {
    const probe = newProbe({ due: null });
    expect((await create(probe, consumer)).ok).toBe(true);
    expect(probe.deadlines).toEqual([25]);
    expect(probe.counts).toEqual([]);
    expect(probe.alerts).toEqual([]);
  });

  it('F10 / OQ-219: an answer that does not name the party asked for is fail closed (consumer refused, nothing written)', async () => {
    const probe = newProbe('empty');
    const r = await create(probe, consumer);
    expect(!r.ok && r.error.code).toBe('BOOKING_DEFAULTER_BLOCKED');
    expect(!r.ok && r.error.details).toEqual([{ field: 'reason', code: 'standing_unavailable' }]);
    expect(probe.bookings).toEqual([]);
  });

  it('F10 / BR-BKG-06: the block turned on between the read and the amenity lock is decided as unavailable: the consumer is refused', async () => {
    const probe = newProbe({ due: null });
    const r = await create(probe, consumer, {}, { block: true, blockAtRead: false });
    expect(!r.ok && r.error.code).toBe('BOOKING_DEFAULTER_BLOCKED');
    expect(!r.ok && r.error.details).toEqual([{ field: 'reason', code: 'standing_unavailable' }]);
    // The block was off when read: nothing was asked, nothing was counted as a failed read, nothing written.
    expect(probe.standingCalls).toEqual([]);
    expect(probe.counts).toEqual([]);
    expect(probe.bookings).toEqual([]);
  });

  it('F10 / BR-BKG-06: the block turned on between the read and the lock: staff with a reason book; the audit says unavailable', async () => {
    const probe = newProbe({ due: null });
    const r = await create(probe, staff, { defaulterOverrideReason: REASON }, { block: true, blockAtRead: false });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(probe.bookings[0]!.defaulterOverrideReason).toBe(REASON);
    const audit = probe.audits.find((a) => a.action === 'bookings.booking.defaulter_override');
    expect(audit?.after).toEqual({
      accountId: null,
      daysOverdue: null,
      defaulterDays: 60,
      standingUnavailable: true,
      reasonLength: REASON.length,
    });
  });

  it('F10 / BR-BKG-06: the block turned off between the read and the lock: the booking is made without a decision', async () => {
    const probe = newProbe({ due: '2026-08-01' });
    const r = await create(probe, consumer, {}, { block: false, blockAtRead: true });
    expect(r.ok, JSON.stringify(r)).toBe(true);
  });

  it('F10 / BR-BKG-06: an approval amenity: the consumer is refused; a staff override lands pending_approval with the reason stored', async () => {
    const refused = newProbe({ due: '2026-10-02' });
    const r = await create(refused, consumer, {}, { approval: true });
    expect(!r.ok && r.error.details).toEqual([{ field: 'reason', code: 'account_overdue', daysOverdue: 61 }]);
    expect(refused.bookings).toEqual([]);
    const probe = newProbe({ due: '2026-10-02' });
    const made = await create(probe, staff, { defaulterOverrideReason: REASON }, { approval: true });
    expect(made.ok, JSON.stringify(made)).toBe(true);
    expect(probe.bookings[0]!.status).toBe('pending_approval');
    expect(probe.bookings[0]!.defaulterOverrideReason).toBe(REASON);
    expect(probe.audits.filter((a) => a.action === 'bookings.booking.defaulter_override')).toHaveLength(1);
  });

  it('OQ-219: a consumer naming defaulterOverrideReason is 403 FORBIDDEN before the standing is asked; nothing written', async () => {
    const probe = newProbe({ due: '2026-09-01' });
    const r = await create(probe, consumer, { defaulterOverrideReason: REASON });
    expect(!r.ok && r.error.code).toBe('FORBIDDEN');
    expect(probe.standingCalls).toEqual([]);
    expect(probe.bookings).toEqual([]);
  });

  it('ADR-0007: a replay of the key answers the first booking even though the account is now overdue', async () => {
    const first = newProbe({ due: null });
    const made = await create(first, consumer);
    expect(made.ok).toBe(true);
    const probe = newProbe(
      { due: '2026-01-01' },
      { replay: { requestHash: 'h-s7', statusCode: 201, response: made.ok && made.value.body } },
    );
    const again = await create(probe, consumer);
    expect(again.ok && again.value.replayed).toBe(true);
    expect(again.ok && again.value.body.id).toBe(BOOKING);
    expect(probe.standingCalls).toEqual([]);
  });
});

describe('BR-BKG-06 / OQ-219 staff override with a reason (audited, stored)', () => {
  it('BR-BKG-06: staff without a reason are refused the same way', async () => {
    const probe = newProbe({ due: '2026-10-02' });
    const r = await create(probe, staff);
    expect(!r.ok && r.error.code).toBe('BOOKING_DEFAULTER_BLOCKED');
    expect(probe.bookings).toEqual([]);
  });

  it('OQ-219: staff with a reason book; the trimmed reason is stored and one audit row names actor, request, account and days', async () => {
    const probe = newProbe({ due: '2026-10-02' });
    const r = await create(probe, staff, { defaulterOverrideReason: `  ${REASON}  ` });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(probe.bookings[0]!.defaulterOverrideReason).toBe(REASON);
    const overrides = probe.audits.filter((a) => a.action === 'bookings.booking.defaulter_override');
    expect(overrides).toEqual([
      {
        action: 'bookings.booking.defaulter_override',
        actorUserId: staff.userId,
        actorKind: 'user',
        meta: META,
        entityType: 'booking',
        entityId: BOOKING,
        tenantId: TENANT,
        propertyId: P,
        after: {
          accountId: ACCOUNT,
          daysOverdue: 61,
          defaulterDays: 60,
          standingUnavailable: false,
          reasonLength: REASON.length,
        },
      },
    ]);
    // The event payloads carry no free text (CLAUDE.md section 10).
    expect(JSON.stringify(probe.outbox)).not.toContain(REASON);
    // F1 (CLAUDE.md section 11, ADR-0014, OQ-16): no audit row holds the reason's words, only its length.
    expect(JSON.stringify(probe.audits)).not.toContain('Dues settled');
    // Staff answers show the reason.
    expect(r.ok && r.value.body.defaulterOverrideReason).toBe(REASON);
  });

  it('OQ-219: staff may override a failing query; the audit row says the standing was unavailable', async () => {
    const probe = newProbe('throws');
    const r = await create(probe, staff, { defaulterOverrideReason: REASON });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const audit = probe.audits.find((a) => a.action === 'bookings.booking.defaulter_override');
    expect(audit?.after).toEqual({
      accountId: null,
      daysOverdue: null,
      defaulterDays: 60,
      standingUnavailable: true,
      reasonLength: REASON.length,
    });
    expect(JSON.stringify(probe.audits)).not.toContain(REASON);
  });

  it('F1 / ADR-0014 / OQ-16: the override audit row (after and before) carries the reason length in code points, never its words', async () => {
    const reason = `  Paid in cash \u{1F600} today  `;
    const probe = newProbe({ due: '2026-10-02' });
    const r = await create(probe, staff, { defaulterOverrideReason: reason });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const row = probe.audits.find((a) => a.action === 'bookings.booking.defaulter_override') as
      { after?: Record<string, unknown>; before?: unknown } | undefined;
    expect(row?.after?.reasonLength).toBe(20);
    expect(row?.before).toBeUndefined();
    expect('reason' in (row?.after ?? {})).toBe(false);
    const text = JSON.stringify(probe.audits);
    expect(text).not.toContain('Paid in cash');
    // The words live only on the booking.
    expect(probe.bookings[0]!.defaulterOverrideReason).toBe('Paid in cash \u{1F600} today');
  });

  it('OQ-219: a reason without a block is ignored: not stored, not audited', async () => {
    const probe = newProbe({ due: '2026-11-01' });
    const r = await create(probe, staff, { defaulterOverrideReason: REASON });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect('defaulterOverrideReason' in probe.bookings[0]!).toBe(false);
    expect(probe.audits.map((a) => a.action)).toEqual(['bookings.booking.created']);
    expect(r.ok && 'defaulterOverrideReason' in r.value.body).toBe(false);
  });

  it('OQ-219: a reason that is blank or longer than 300 characters is 400 on defaulterOverrideReason before any read', async () => {
    for (const reason of ['   ', 'r'.repeat(301)]) {
      const probe = newProbe({ due: '2026-10-02' });
      const r = await create(probe, staff, { defaulterOverrideReason: reason });
      expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
      expect(!r.ok && r.error.details?.[0]).toMatchObject({ field: 'defaulterOverrideReason' });
      expect(probe.standingCalls).toEqual([]);
    }
  });
});

describe('BR-BKG-06 the quote explains the block before a hold', () => {
  const quote = (probe: Probe, actor: Actor, opts: Opts = {}, body: Record<string, unknown> = {}) =>
    new SlotService(fakeDeps(probe, opts)).quote(
      actor,
      P,
      { amenityId: AMENITY, startsAt: [SLOT_9], headCount: 1, unitId: UNIT, ...body } as never,
      META,
    );

  it('BR-BKG-06: a consumer quote shows defaulter { blocked, daysOverdue, reason } for the unit account', async () => {
    const probe = newProbe({ due: '2026-10-02' });
    const r = await quote(probe, consumer);
    expect(r.ok && r.value.defaulter).toEqual({ blocked: true, daysOverdue: 61, reason: 'overdue' });
    expect(probe.standingCalls[0]!.parties).toEqual([{ kind: 'unit', id: UNIT }]);
  });

  it('BR-BKG-06: at exactly N days the quote says not blocked; with the block off there is no defaulter key', async () => {
    expect((await quote(newProbe({ due: '2026-10-03' }), consumer)).ok).toBe(true);
    const at = await quote(newProbe({ due: '2026-10-03' }), consumer);
    expect(at.ok && at.value.defaulter).toEqual({ blocked: false, daysOverdue: 60 });
    const off = await quote(newProbe({ due: '2026-01-01' }), consumer, { block: false });
    expect(off.ok && 'defaulter' in off.value).toBe(false);
  });

  it('BR-BKG-06 / F5: staff quotes show it for the unit and member they name (residency checks them), or without units the member', async () => {
    const probe1 = newProbe({ due: '2026-10-02' });
    const unit = await quote(probe1, staff, {}, { memberId: MEMBER });
    expect(unit.ok && unit.value.defaulter).toEqual({ blocked: true, daysOverdue: 61, reason: 'overdue' });
    expect(probe1.standingCalls[0]!.parties).toEqual([{ kind: 'unit', id: UNIT }]);
    const probe = newProbe({ due: '2026-10-02' });
    const member = await quote(probe, staff, { hasUnits: false }, { unitId: null, memberId: MEMBER });
    expect(member.ok && member.value.defaulter).toEqual({ blocked: true, daysOverdue: 61, reason: 'overdue' });
    expect(probe.standingCalls[0]!.parties).toEqual([{ kind: 'member', id: MEMBER }]);
  });

  it('F5 / BR-BKG-06: a staff quote naming a unit without its member cannot be checked: defaulter null, nothing read', async () => {
    const probe = newProbe({ due: '2026-10-02' });
    const r = await quote(probe, staff);
    expect(r.ok).toBe(true);
    expect(r.ok && r.value.defaulter).toBeNull();
    expect(probe.standingCalls).toEqual([]);
  });

  it('F5 / BR-BKG-06: a staff quote naming a member the property does not hold is 400 on memberId; nothing read', async () => {
    const probe = newProbe({ due: '2026-10-02' });
    const r = await quote(probe, staff, { eligibility: 'no-member' }, { memberId: MEMBER });
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    expect(!r.ok && r.error.details).toEqual([{ field: 'memberId', message: 'must name a member of this property' }]);
    expect(probe.standingCalls).toEqual([]);
  });

  it('F5 / BR-BKG-06: a staff quote naming a unit the member does not occupy is 400 on unitId; nothing read', async () => {
    const probe = newProbe({ due: '2026-10-02' });
    const r = await quote(probe, staff, { eligibility: 'not-occupant' }, { memberId: MEMBER });
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    expect(!r.ok && r.error.details).toEqual([
      { field: 'unitId', message: 'must name a unit the member occupies in this property' },
    ]);
    expect(probe.standingCalls).toEqual([]);
  });

  it('OQ-219 / F7: a quote naming no account says null; a failing query says blocked, unknown days, reason unavailable (never overdue)', async () => {
    const none = await quote(newProbe({ due: '2026-10-02' }), staff, {}, { unitId: null });
    expect(none.ok && none.value.defaulter).toBeNull();
    const failed = await quote(newProbe('throws'), consumer);
    expect(failed.ok && failed.value.defaulter).toEqual({ blocked: true, daysOverdue: null, reason: 'unavailable' });
  });

  it('F2 / NFR-13: a quote whose standing times out is counted and alerted (operation quote, reason timeout)', async () => {
    const probe = newProbe('hangs');
    const r = await quote(probe, consumer);
    expect(r.ok && r.value.defaulter).toEqual({ blocked: true, daysOverdue: null, reason: 'unavailable' });
    const attrs = { tenantId: TENANT, propertyId: P, amenityId: AMENITY, operation: 'quote', reason: 'timeout' };
    expect(probe.counts).toEqual([{ metric: 'bookings_defaulter_standing_unavailable_total', attrs }]);
    expect(probe.alerts).toEqual([{ name: 'bookings_defaulter_standing_unavailable', attrs }]);
  });
});

describe('OQ-219 reads show the override reason to staff only', () => {
  it('OQ-219: a staff read shows defaulterOverrideReason; the consumer read of the same booking does not', async () => {
    const probe = newProbe({ due: '2026-10-02' });
    expect((await create(probe, staff, { defaulterOverrideReason: REASON })).ok).toBe(true);
    const svc = new BookingService(fakeDeps(probe));
    const byStaff = await svc.get(staff, P, BOOKING, META);
    expect(byStaff.ok && byStaff.value.defaulterOverrideReason).toBe(REASON);
    const staffList = await svc.list(staff, P, { limit: 10 }, META);
    expect(staffList.ok && staffList.value.items[0]!.defaulterOverrideReason).toBe(REASON);
    const byConsumer = await svc.get(consumer, P, BOOKING, META);
    expect(byConsumer.ok, JSON.stringify(byConsumer)).toBe(true);
    expect(byConsumer.ok && 'defaulterOverrideReason' in byConsumer.value).toBe(false);
    const mine = await svc.getMine(consumer, P, BOOKING, META);
    expect(mine.ok && 'defaulterOverrideReason' in mine.value).toBe(false);
    const myList = await svc.listMine(consumer, { propertyId: P, when: 'upcoming', limit: 10 }, META);
    expect(myList.ok && myList.value.items.some((b) => 'defaulterOverrideReason' in b)).toBe(false);
  });
});

describe('OQ-289 / R31 the overdue block does not apply while billing is off (F12)', () => {
  const quote = (probe: Probe, actor: Actor, opts: Opts = {}) =>
    new SlotService(fakeDeps(probe, opts)).quote(
      actor,
      P,
      { amenityId: AMENITY, startsAt: [SLOT_9], headCount: 1, unitId: UNIT } as never,
      META,
    );

  it.each([
    [true, true, 'refused'],
    [true, false, 'booked'],
    [false, true, 'booked'],
    [false, false, 'booked'],
  ] as const)(
    'OQ-289: block %s, billing %s: an account 61 days overdue (N 60) is %s at creation; the standing is read only when both are on',
    async (block, billing, outcome) => {
      const probe = newProbe({ due: '2026-10-02' });
      const r = await create(probe, consumer, {}, { block, billing });
      if (outcome === 'refused') expect(!r.ok && r.error.code).toBe('BOOKING_DEFAULTER_BLOCKED');
      else expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(probe.standingCalls.length).toBe(block && billing ? 1 : 0);
    },
  );

  it.each([
    [true, true, true],
    [true, false, false],
    [false, true, false],
    [false, false, false],
  ] as const)('OQ-289: block %s, billing %s: the quote shows defaulter: %s', async (block, billing, shown) => {
    const probe = newProbe({ due: '2026-10-02' });
    const r = await quote(probe, consumer, { block, billing });
    expect(r.ok).toBe(true);
    expect(r.ok && 'defaulter' in r.value).toBe(shown);
    expect(probe.standingCalls.length).toBe(shown ? 1 : 0);
  });

  it('OQ-289: with billing off a staff reason is ignored: booked, not stored, no override audit, no standing read', async () => {
    const probe = newProbe({ due: '2026-10-02' });
    const r = await create(probe, staff, { defaulterOverrideReason: REASON }, { billing: false });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect('defaulterOverrideReason' in probe.bookings[0]!).toBe(false);
    expect(probe.audits.map((a) => a.action)).toEqual(['bookings.booking.created']);
    expect(probe.standingCalls).toEqual([]);
    expect(probe.counts).toEqual([]);
  });
});
