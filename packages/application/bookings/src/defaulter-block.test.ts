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

const amenityOf = (block: boolean, days = 60): Amenity => {
  const r = createAmenity(
    { name: 'Party Hall', category: 'Hall', mode: 'exclusive', slotMinutes: 60 },
    { id: AMENITY, tenantId: TENANT, propertyId: P },
  );
  if (!r.ok) throw new Error('fixture');
  return {
    ...r.value,
    status: 'active',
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

/** The standing Receivables answers: the account's oldest overdue due date (null when nothing is overdue). */
type StandingMode = { due: string | null } | 'throws' | 'hangs';

interface Probe {
  open: boolean;
  bookings: Booking[];
  audits: { action: string; actorUserId: string | null; meta: unknown; entityId: string; after: unknown }[];
  outbox: { type: string; payload: Record<string, unknown> }[];
  standingCalls: Parameters<BookingStanding['forParties']>[0][];
  standing: StandingMode;
  replay: { requestHash: string; statusCode: number; response: unknown } | null;
}

const newProbe = (standing: StandingMode = { due: null }, over: Partial<Probe> = {}): Probe => ({
  open: false,
  bookings: [],
  audits: [],
  outbox: [],
  standingCalls: [],
  standing,
  replay: null,
  ...over,
});

function fakeDeps(
  probe: Probe,
  opts: { block?: boolean; days?: number; paid?: boolean; hasUnits?: boolean } = {},
): BookingsDeps {
  const amenity = amenityOf(opts.block ?? true, opts.days ?? 60);
  const tx = {
    amenities: { get: async (id: string) => (id === AMENITY ? amenity : null) },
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
  const answer = (input: Parameters<BookingStanding['forParties']>[0]): BookingStandingAnswer[] =>
    input.parties.map((party) => {
      const due = typeof probe.standing === 'object' ? probe.standing.due : null;
      const days = due === null ? 0 : Math.round((Date.parse(input.today) - Date.parse(due)) / 86_400_000);
      return {
        party,
        accountId: ACCOUNT,
        oldestOverdueDueDate: due as never,
        daysOverdue: days,
        overdueMinor: due === null ? 0n : 118_000n,
      };
    });
  const standing: BookingStanding = {
    forParties: async (input) => {
      if (probe.open) throw new Error('the standing query was called while a bookings transaction is open');
      probe.standingCalls.push(input);
      if (probe.standing === 'throws') throw new Error('receivables unavailable');
      if (probe.standing === 'hangs') return new Promise<never>(() => undefined);
      return answer(input);
    },
  };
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
    modules: { isEnabled: async () => true },
    flags: { isEnabled: async () => true },
    digest: { sha256Hex: sha },
    members: {
      memberIdForUser: async () => MEMBER,
      bookingEligibility: async () => ({
        memberId: MEMBER,
        memberStatus: 'active' as const,
        occupancy: opts.hasUnits === false ? null : { type: 'owner' as const, isPrimary: true },
      }),
    },
    charges: {
      price: async () => ok(PRICED),
      usableChargeHeads: async (_t: string, _p: string, ids: readonly string[]) => new Set(ids),
    },
    credit: { usable: async () => [] },
    standing,
    standingTimeoutMs: 25,
    // The composition root's time bound, as a test double with a real timer.
    deadline: {
      within: <T>(work: Promise<T>, ms: number) =>
        Promise.race([work, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('deadline')), ms))]),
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
        after: { accountId: ACCOUNT, daysOverdue: 61, defaulterDays: 60, standingUnavailable: false, reason: REASON },
      },
    ]);
    // The event payloads carry no free text (CLAUDE.md section 10).
    expect(JSON.stringify(probe.outbox)).not.toContain(REASON);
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
      reason: REASON,
    });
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

  it('BR-BKG-06: a consumer quote shows defaulter { blocked, daysOverdue } for the unit account', async () => {
    const probe = newProbe({ due: '2026-10-02' });
    const r = await quote(probe, consumer);
    expect(r.ok && r.value.defaulter).toEqual({ blocked: true, daysOverdue: 61 });
    expect(probe.standingCalls[0]!.parties).toEqual([{ kind: 'unit', id: UNIT }]);
  });

  it('BR-BKG-06: at exactly N days the quote says not blocked; with the block off there is no defaulter key', async () => {
    expect((await quote(newProbe({ due: '2026-10-03' }), consumer)).ok).toBe(true);
    const at = await quote(newProbe({ due: '2026-10-03' }), consumer);
    expect(at.ok && at.value.defaulter).toEqual({ blocked: false, daysOverdue: 60 });
    const off = await quote(newProbe({ due: '2026-01-01' }), consumer, { block: false });
    expect(off.ok && 'defaulter' in off.value).toBe(false);
  });

  it('BR-BKG-06: staff quotes show it too, for the unit or (without units) the member they name', async () => {
    const unit = await quote(newProbe({ due: '2026-10-02' }), staff);
    expect(unit.ok && unit.value.defaulter).toEqual({ blocked: true, daysOverdue: 61 });
    const probe = newProbe({ due: '2026-10-02' });
    const member = await quote(probe, staff, { hasUnits: false }, { unitId: null, memberId: MEMBER });
    expect(member.ok && member.value.defaulter).toEqual({ blocked: true, daysOverdue: 61 });
    expect(probe.standingCalls[0]!.parties).toEqual([{ kind: 'member', id: MEMBER }]);
  });

  it('OQ-219: a quote naming no account says null; a failing query says blocked with unknown days', async () => {
    const none = await quote(newProbe({ due: '2026-10-02' }), staff, {}, { unitId: null });
    expect(none.ok && none.value.defaulter).toBeNull();
    const failed = await quote(newProbe('throws'), consumer);
    expect(failed.ok && failed.value.defaulter).toEqual({ blocked: true, daysOverdue: null });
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
