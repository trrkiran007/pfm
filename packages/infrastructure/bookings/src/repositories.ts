import { checkedCursor, type CursorKind } from '@propsquare/platform';
import type {
  AmenityRepository,
  BlackoutRepository,
  BookingDepositRepository,
  BookingDepositRow,
  BookingInbox,
  BookingListFilter,
  DepositSweepCursor,
  DepositSweepJobRepository,
  UndecidedDeposit,
  BookingPaymentRepository,
  BookingPaymentRow,
  BookingRepository,
  DueReminder,
  HoldJobRepository,
  PendingStartJobRepository,
  ReminderJobRepository,
  PolicyRepository,
  PriceRepository,
  ScheduleRepository,
  SettingsRepository,
} from '@propsquare/application-bookings';
import {
  weeklyMinutes,
  type ActiveBooking,
  type Booking,
  type BookingState,
  type LimitUsage,
} from '@propsquare/domain-bookings';
import type { Page, PageRequest } from '@propsquare/application-kernel';
import {
  type Amenity,
  type AmenityStatus,
  type Blackout,
  type BookingLimits,
  type BookingMode,
  type CancellationTier,
  type ApprovalMode,
  type Eligibility,
  type PriceTable,
  type WeeklyWindow,
  type Weekday,
} from '@propsquare/domain-bookings';
import type { IdGenerator } from '@propsquare/shared-kernel';
import {
  and,
  asc,
  desc as desc_,
  eq,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as s from './schema';

type Db = NodePgDatabase;

const CLAMP = (n: number) => Math.min(Math.max(Math.trunc(n) || 50, 1), 200);
const encodeCursor = (name: string, id: string) => Buffer.from(JSON.stringify([name, id])).toString('base64url');
const decodeCursor = (c: string | undefined, kinds: readonly CursorKind[]): string[] | null => {
  if (!c) return null;
  try {
    return checkedCursor(JSON.parse(Buffer.from(c, 'base64url').toString('utf8')), kinds);
  } catch {
    return null;
  }
};

const toAmenity = (r: typeof s.amenity.$inferSelect): Amenity => ({
  id: r.id,
  tenantId: r.tenantId,
  propertyId: r.propertyId,
  name: r.name,
  category: r.category,
  description: r.description,
  locationText: r.locationText,
  capacity: r.capacity,
  rulesText: r.rulesText,
  status: r.status as AmenityStatus,
  mode: r.mode as BookingMode,
  approvalMode: r.approvalMode as ApprovalMode,
  slotMinutes: r.slotMinutes,
  bufferMinutes: r.bufferMinutes,
  structureNodeId: r.structureNodeId,
  photos: [...r.photos],
  eligibility: r.eligibility as unknown as Eligibility,
  limits: r.limits as unknown as BookingLimits,
  version: r.version,
});

export class DrizzleAmenityRepository implements AmenityRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorUserId: string | null,
  ) {}

  async get(id: string, opts: { forUpdate?: boolean } = {}): Promise<Amenity | null> {
    const q = this.db
      .select()
      .from(s.amenity)
      .where(and(eq(s.amenity.id, id), eq(s.amenity.propertyId, this.propertyId), isNull(s.amenity.deletedAt)));
    const [r] = opts.forUpdate ? await q.for('update') : await q;
    return r ? toAmenity(r) : null;
  }

  /** R25 m1: the amenities of the given ids in one read, no lock. */
  async getMany(ids: readonly string[]): Promise<Amenity[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    const rows = await this.db
      .select()
      .from(s.amenity)
      .where(
        and(inArray(s.amenity.id, unique), eq(s.amenity.propertyId, this.propertyId), isNull(s.amenity.deletedAt)),
      );
    return rows.map(toAmenity);
  }

  async list(
    filter: { statuses?: readonly AmenityStatus[]; ids?: readonly string[] },
    page: PageRequest,
  ): Promise<Page<Amenity>> {
    const limit = CLAMP(page.limit);
    if (filter.ids?.length === 0) return { items: [], nextCursor: null };
    const conds: SQL[] = [eq(s.amenity.propertyId, this.propertyId), isNull(s.amenity.deletedAt)];
    if (filter.statuses) conds.push(inArray(s.amenity.status, [...filter.statuses]));
    if (filter.ids) conds.push(inArray(s.amenity.id, [...filter.ids]));
    const cursor = decodeCursor(page.cursor, ['text', 'uuid']);
    if (cursor) conds.push(sql`(${s.amenity.name}, ${s.amenity.id}) > (${cursor[0]}, ${cursor[1]})`);
    const rows = await this.db
      .select()
      .from(s.amenity)
      .where(and(...conds))
      .orderBy(asc(s.amenity.name), asc(s.amenity.id))
      .limit(limit + 1);
    const items = rows.slice(0, limit).map(toAmenity);
    const last = items[items.length - 1];
    return { items, nextCursor: rows.length > limit && last ? encodeCursor(last.name, last.id) : null };
  }

  async all(): Promise<Amenity[]> {
    const rows = await this.db
      .select()
      .from(s.amenity)
      .where(and(eq(s.amenity.propertyId, this.propertyId), isNull(s.amenity.deletedAt)))
      .orderBy(asc(s.amenity.name), asc(s.amenity.id));
    return rows.map(toAmenity);
  }

  async insert(a: Amenity): Promise<void> {
    await this.db.insert(s.amenity).values({
      id: a.id,
      tenantId: this.tenantId,
      propertyId: this.propertyId,
      name: a.name,
      category: a.category,
      description: a.description,
      locationText: a.locationText,
      capacity: a.capacity,
      rulesText: a.rulesText,
      status: a.status,
      mode: a.mode,
      approvalMode: a.approvalMode,
      slotMinutes: a.slotMinutes,
      bufferMinutes: a.bufferMinutes,
      structureNodeId: a.structureNodeId,
      photos: [...a.photos],
      eligibility: {
        ...a.eligibility,
        occupancyTypes: [...a.eligibility.occupancyTypes],
        reservedPlanCodes: [...a.eligibility.reservedPlanCodes],
      },
      limits: { ...a.limits },
      version: a.version,
      createdBy: this.actorUserId,
      updatedBy: this.actorUserId,
    });
  }

  async update(a: Amenity, expectedVersion: number): Promise<boolean> {
    const rows = await this.db
      .update(s.amenity)
      .set({
        name: a.name,
        category: a.category,
        description: a.description,
        locationText: a.locationText,
        capacity: a.capacity,
        rulesText: a.rulesText,
        status: a.status,
        mode: a.mode,
        approvalMode: a.approvalMode,
        slotMinutes: a.slotMinutes,
        bufferMinutes: a.bufferMinutes,
        structureNodeId: a.structureNodeId,
        photos: [...a.photos],
        eligibility: {
          ...a.eligibility,
          occupancyTypes: [...a.eligibility.occupancyTypes],
          reservedPlanCodes: [...a.eligibility.reservedPlanCodes],
        },
        limits: { ...a.limits },
        version: a.version,
        updatedAt: sql`now()`,
        updatedBy: this.actorUserId,
      })
      .where(
        and(eq(s.amenity.id, a.id), eq(s.amenity.propertyId, this.propertyId), eq(s.amenity.version, expectedVersion)),
      )
      .returning({ id: s.amenity.id });
    return rows.length === 1;
  }
}

export class DrizzleScheduleRepository implements ScheduleRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorUserId: string | null,
    private readonly ids: IdGenerator,
  ) {}

  async list(amenityId: string): Promise<WeeklyWindow[]> {
    const rows = await this.db
      .select()
      .from(s.amenitySchedule)
      .where(and(eq(s.amenitySchedule.amenityId, amenityId), eq(s.amenitySchedule.propertyId, this.propertyId)))
      .orderBy(asc(s.amenitySchedule.weekday), asc(s.amenitySchedule.openMinute));
    return rows.map((r) => ({ weekday: r.weekday as Weekday, openMinute: r.openMinute, closeMinute: r.closeMinute }));
  }

  async replace(amenityId: string, windows: readonly WeeklyWindow[]): Promise<void> {
    await this.db
      .delete(s.amenitySchedule)
      .where(and(eq(s.amenitySchedule.amenityId, amenityId), eq(s.amenitySchedule.propertyId, this.propertyId)));
    if (windows.length === 0) return;
    await this.db.insert(s.amenitySchedule).values(
      windows.map((w) => ({
        id: this.ids.next(),
        tenantId: this.tenantId,
        propertyId: this.propertyId,
        amenityId,
        weekday: w.weekday,
        openMinute: w.openMinute,
        closeMinute: w.closeMinute,
        createdBy: this.actorUserId,
      })),
    );
  }
}

export class DrizzleBlackoutRepository implements BlackoutRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorUserId: string | null,
  ) {}

  private select() {
    return this.db.select({
      id: s.amenityBlackout.id,
      amenityId: s.amenityBlackout.amenityId,
      reason: s.amenityBlackout.reason,
      closure: s.amenityBlackout.closure,
      startsAt: sql<Date>`lower(${s.amenityBlackout.period})`,
      endsAt: sql<Date>`upper(${s.amenityBlackout.period})`,
    });
  }

  async list(amenityId: string): Promise<Blackout[]> {
    const rows = await this.select()
      .from(s.amenityBlackout)
      .where(and(eq(s.amenityBlackout.amenityId, amenityId), eq(s.amenityBlackout.propertyId, this.propertyId)))
      .orderBy(asc(sql`lower(${s.amenityBlackout.period})`), asc(s.amenityBlackout.id));
    return rows.map(toBlackout);
  }

  async get(id: string): Promise<(Blackout & { readonly amenityId: string }) | null> {
    const [r] = await this.select()
      .from(s.amenityBlackout)
      .where(and(eq(s.amenityBlackout.id, id), eq(s.amenityBlackout.propertyId, this.propertyId)));
    return r ? { ...toBlackout(r), amenityId: r.amenityId } : null;
  }

  async insert(amenityId: string, b: Blackout): Promise<void> {
    await this.db.insert(s.amenityBlackout).values({
      id: b.id,
      tenantId: this.tenantId,
      propertyId: this.propertyId,
      amenityId,
      period: sql`tstzrange(${b.startsAt}, ${b.endsAt}, '[)')`,
      reason: b.reason,
      closure: b.closure,
      version: 1,
      createdBy: this.actorUserId,
      updatedBy: this.actorUserId,
    });
  }

  async delete(id: string): Promise<void> {
    await this.db
      .delete(s.amenityBlackout)
      .where(and(eq(s.amenityBlackout.id, id), eq(s.amenityBlackout.propertyId, this.propertyId)));
  }
}

const toBlackout = (r: { id: string; reason: string; closure: boolean; startsAt: Date; endsAt: Date }): Blackout => ({
  id: r.id,
  startsAt: new Date(r.startsAt),
  endsAt: new Date(r.endsAt),
  reason: r.reason,
  closure: r.closure,
});

/** Price rules: the standard row carries the deposit; peak and weekend rows are optional (AMN-04). */
export class DrizzlePriceRepository implements PriceRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorUserId: string | null,
    private readonly ids: IdGenerator,
  ) {}

  async get(amenityId: string): Promise<PriceTable | null> {
    const rows = await this.db
      .select()
      .from(s.amenityPriceRule)
      .where(and(eq(s.amenityPriceRule.amenityId, amenityId), eq(s.amenityPriceRule.propertyId, this.propertyId)));
    const standard = rows.find((r) => r.kind === 'standard');
    if (!standard) return null;
    const peak = rows.find((r) => r.kind === 'peak');
    const weekend = rows.find((r) => r.kind === 'weekend');
    return {
      basis: standard.basis as PriceTable['basis'],
      standardMinor: standard.amountMinor,
      depositMinor: standard.depositMinor,
      weekendMinor: weekend ? weekend.amountMinor : null,
      peak:
        peak && peak.weekdays && peak.fromMinute !== null && peak.toMinute !== null
          ? {
              weekdays: peak.weekdays.map((d) => d as Weekday),
              fromMinute: peak.fromMinute,
              toMinute: peak.toMinute,
              amountMinor: peak.amountMinor,
            }
          : null,
      currency: standard.currency,
      chargeHeadId: standard.chargeHeadId ?? null,
    };
  }

  async replace(amenityId: string, t: PriceTable): Promise<void> {
    await this.db
      .delete(s.amenityPriceRule)
      .where(and(eq(s.amenityPriceRule.amenityId, amenityId), eq(s.amenityPriceRule.propertyId, this.propertyId)));
    const base = {
      tenantId: this.tenantId,
      propertyId: this.propertyId,
      amenityId,
      basis: t.basis,
      currency: t.currency,
      version: 1,
      createdBy: this.actorUserId,
      updatedBy: this.actorUserId,
    };
    const values = [
      {
        ...base,
        id: this.ids.next(),
        kind: 'standard',
        amountMinor: t.standardMinor,
        depositMinor: t.depositMinor,
        chargeHeadId: t.chargeHeadId ?? null,
      },
      ...(t.weekendMinor !== null
        ? [{ ...base, id: this.ids.next(), kind: 'weekend', amountMinor: t.weekendMinor, depositMinor: 0n }]
        : []),
      ...(t.peak
        ? [
            {
              ...base,
              id: this.ids.next(),
              kind: 'peak',
              amountMinor: t.peak.amountMinor,
              depositMinor: 0n,
              weekdays: [...t.peak.weekdays],
              fromMinute: t.peak.fromMinute,
              toMinute: t.peak.toMinute,
            },
          ]
        : []),
    ];
    await this.db.insert(s.amenityPriceRule).values(values);
  }
}

/** AMN-08: one row per amenity; a replacement is an update that bumps the version. */
export class DrizzlePolicyRepository implements PolicyRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorUserId: string | null,
    private readonly ids: IdGenerator,
  ) {}

  async get(amenityId: string): Promise<CancellationTier[] | null> {
    const [r] = await this.db
      .select({ tiers: s.cancellationPolicy.tiers })
      .from(s.cancellationPolicy)
      .where(and(eq(s.cancellationPolicy.amenityId, amenityId), eq(s.cancellationPolicy.propertyId, this.propertyId)));
    return r ? r.tiers.map((t) => ({ hoursBefore: t.hoursBefore, refundPercent: t.refundPercent })) : null;
  }

  async replace(amenityId: string, tiers: readonly CancellationTier[]): Promise<void> {
    const existing = await this.db
      .select({ version: s.cancellationPolicy.version })
      .from(s.cancellationPolicy)
      .where(and(eq(s.cancellationPolicy.amenityId, amenityId), eq(s.cancellationPolicy.propertyId, this.propertyId)));
    const rows = existing[0];
    if (rows) {
      await this.db
        .update(s.cancellationPolicy)
        .set({
          tiers: tiers.map((t) => ({ ...t })),
          version: rows.version + 1,
          updatedAt: sql`now()`,
          updatedBy: this.actorUserId,
        })
        .where(
          and(eq(s.cancellationPolicy.amenityId, amenityId), eq(s.cancellationPolicy.propertyId, this.propertyId)),
        );
      return;
    }
    await this.db.insert(s.cancellationPolicy).values({
      id: this.ids.next(),
      tenantId: this.tenantId,
      propertyId: this.propertyId,
      amenityId,
      tiers: tiers.map((t) => ({ ...t })),
      version: 1,
      createdBy: this.actorUserId,
      updatedBy: this.actorUserId,
    });
  }
}

/** Slot-blocking statuses (OQ-52): the exclusion constraint, availability, shared capacity and the mode-change guard. */
const SLOT_BLOCKING_STATUSES = ['held', 'pending_approval', 'confirmed', 'checked_in'] as const;
/** Booking-limit statuses (BR-BKG-04, OQ-57): a checked-in booking no longer counts toward member or unit limits. */
const LIMIT_COUNTED_STATUSES = ['held', 'pending_approval', 'confirmed'] as const;
/** Closure-cancellable statuses (AMN-09): `checked_in` -> `cancelled` is not a legal transition (section 12). */
const CLOSURE_CANCELLABLE_STATUSES = ['held', 'pending_approval', 'confirmed'] as const;

type BookingRow = typeof s.booking.$inferSelect;

/** Maps a row to the domain booking. `blockedUntil` comes from the range's upper bound (buffer included). */
const toBooking = (r: BookingRow & { blockedUntil: Date }): Booking => {
  const snap = r.termsSnapshot;
  if (!snap) throw new Error(`booking ${r.id} has no terms snapshot`);
  return {
    id: r.id,
    tenantId: r.tenantId,
    propertyId: r.propertyId,
    amenityId: r.amenityId,
    unitId: r.unitId,
    memberId: r.memberId,
    startsAt: new Date(r.startsAt),
    endsAt: new Date(r.endsAt),
    blockedUntil: new Date(r.blockedUntil),
    headCount: r.headCount,
    exclusive: r.exclusive,
    status: r.status as BookingState,
    feeMinor: BigInt(r.feeMinor),
    taxMinor: BigInt(r.taxMinor),
    depositMinor: BigInt(r.depositMinor),
    refundMinor: BigInt(r.refundMinor),
    currency: r.currency,
    termsHash: snap.termsHash,
    canonicalTerms: snap.canonicalTerms,
    amenitySnapshot: { ...snap.amenity },
    cancellationTiers: snap.cancellationTiers.map((t) => ({ ...t })),
    createdByKind: r.createdByKind as Booking['createdByKind'],
    holdExpiresAt: r.holdExpiresAt ? new Date(r.holdExpiresAt) : null,
    decisionReason: r.decisionReason,
    cancelInitiator: r.cancelInitiator as Booking['cancelInitiator'],
    cancelReason: r.cancelReason,
    version: r.version,
    // I6 slice 3 (0092): a paid booking's option, snapshot and priced day; absent on free bookings and rows before 0092.
    ...(r.paymentOption ? paidFieldsOf(r) : {}),
    // I6 slice 7 (OQ-219): present only on a booking a staff member created over the defaulter block.
    ...(r.defaulterOverrideReason !== null ? { defaulterOverrideReason: r.defaulterOverrideReason } : {}),
    // I6 slice 4 (OQ-217): present once the payment of a confirmed booking was reversed.
    ...(r.paymentReversedAt ? { paymentReversedAt: new Date(r.paymentReversedAt) } : {}),
    // I6 slice 5 (0101, BR-BKG-05): the refund split of a cancelled or rejected paid booking; null otherwise.
    refundSplit:
      r.refundFeeMinor !== null && r.refundTaxMinor !== null && r.refundDepositMinor !== null
        ? {
            feeMinor: BigInt(r.refundFeeMinor),
            taxMinor: BigInt(r.refundTaxMinor),
            depositMinor: BigInt(r.refundDepositMinor),
            // OQ-268 (0103): present only when a full-basis refund returned a round-off.
            ...(r.refundRoundOffMinor !== null && BigInt(r.refundRoundOffMinor) !== 0n
              ? { roundOffMinor: BigInt(r.refundRoundOffMinor) }
              : {}),
          }
        : null,
  };
};

/** I6 slice 5 (0101, BR-BKG-05): the refund split columns of a transition that recorded one (written once). */
const refundSplitColumns = (b: Booking) =>
  b.refundSplit
    ? {
        refundFeeMinor: b.refundSplit.feeMinor,
        refundTaxMinor: b.refundSplit.taxMinor,
        refundDepositMinor: b.refundSplit.depositMinor,
        refundRoundOffMinor: b.refundSplit.roundOffMinor ? b.refundSplit.roundOffMinor : null,
      }
    : {};

/** OQ-229: the payment option and charge snapshot of a paid booking row (every column is set: booking_payment_snapshot). */
const paidFieldsOf = (r: BookingRow): Pick<Booking, 'paymentOption' | 'charge' | 'pricedOn'> => ({
  paymentOption: r.paymentOption as NonNullable<Booking['paymentOption']>,
  charge: {
    chargeHeadId: r.chargeHeadId,
    taxRateBp: r.taxRateBp ?? 0,
    hsnSac: r.hsnSac,
    lineDescription: r.lineDescription,
    roundOffEnabled: r.roundOffEnabled ?? false,
    collectingEntityId: r.collectingEntityId ?? '',
    feeMinor: BigInt(r.feeMinor),
    taxMinor: BigInt(r.taxMinor),
    depositMinor: BigInt(r.depositMinor),
    roundOffMinor: BigInt(r.roundOffMinor),
    totalMinor: BigInt(r.totalMinor ?? 0n),
  },
  pricedOn: r.pricedOn,
});

export class DrizzleBookingRepository implements BookingRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorUserId: string | null,
    private readonly ids: IdGenerator,
  ) {}

  /** The booking row with `blocked_during`'s upper bound selected as `blockedUntil`. */
  private select() {
    return this.db.select({
      ...getTableColumns(s.booking),
      blockedUntil: sql<Date>`upper(${s.booking.blockedDuring})`,
    });
  }

  async overlapping(amenityId: string, from: Date, to: Date): Promise<ActiveBooking[]> {
    const rows = await this.db
      .select({
        id: s.booking.id,
        startsAt: s.booking.startsAt,
        blockedUntil: sql<Date>`upper(${s.booking.blockedDuring})`,
        headCount: s.booking.headCount,
        status: s.booking.status,
        holdExpiresAt: s.booking.holdExpiresAt,
        exclusive: s.booking.exclusive,
      })
      .from(s.booking)
      .where(
        and(
          eq(s.booking.amenityId, amenityId),
          eq(s.booking.propertyId, this.propertyId),
          sql`${s.booking.blockedDuring} && tstzrange(${from}, ${to}, '[)')`,
        ),
      );
    return rows.map((r) => ({
      id: r.id,
      startsAt: new Date(r.startsAt),
      blockedUntil: new Date(r.blockedUntil),
      headCount: r.headCount,
      status: r.status as ActiveBooking['status'],
      holdExpiresAt: r.holdExpiresAt ? new Date(r.holdExpiresAt) : null,
      exclusive: r.exclusive,
    }));
  }

  /**
   * AMN-02 mode guard: slot-blocking bookings that have not yet released their time. A booking in progress (started,
   * not ended, buffer included) counts, so `upper(blocked_during) > now` rather than `starts_at > now` (m7).
   */
  async countFutureBlocking(amenityId: string, now: Date): Promise<number> {
    const [r] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(s.booking)
      .where(
        and(
          eq(s.booking.amenityId, amenityId),
          eq(s.booking.propertyId, this.propertyId),
          sql`upper(${s.booking.blockedDuring}) > ${now}`,
          inArray(s.booking.status, [...SLOT_BLOCKING_STATUSES]),
        ),
      );
    return r?.n ?? 0;
  }

  async insert(b: Booking): Promise<void> {
    await this.db.insert(s.booking).values({
      id: b.id,
      tenantId: this.tenantId,
      propertyId: this.propertyId,
      amenityId: b.amenityId,
      unitId: b.unitId,
      memberId: b.memberId,
      startsAt: b.startsAt,
      endsAt: b.endsAt,
      // Start to end plus the buffer (BR-BKG-01); the constraint checks overlaps on this range.
      blockedDuring: sql`tstzrange(${b.startsAt}, ${b.blockedUntil}, '[)')`,
      headCount: b.headCount,
      exclusive: b.exclusive,
      status: b.status,
      feeMinor: b.feeMinor,
      taxMinor: b.taxMinor,
      depositMinor: b.depositMinor,
      refundMinor: b.refundMinor,
      currency: b.currency,
      termsSnapshot: {
        termsHash: b.termsHash,
        canonicalTerms: b.canonicalTerms,
        amenity: { ...b.amenitySnapshot },
        cancellationTiers: b.cancellationTiers.map((t) => ({ ...t })),
      },
      createdByKind: b.createdByKind,
      // BKG-04: a held booking carries its hold expiry (constraint booking_check3); other statuses carry null.
      holdExpiresAt: b.holdExpiresAt,
      // I6 slice 3 (0092, OQ-229): the round-off and total of every booking, and a paid booking's option and snapshot.
      roundOffMinor: b.charge?.roundOffMinor ?? 0n,
      totalMinor: b.charge?.totalMinor ?? b.feeMinor + b.taxMinor + b.depositMinor,
      paymentOption: b.paymentOption ?? null,
      chargeHeadId: b.charge?.chargeHeadId ?? null,
      taxRateBp: b.charge ? b.charge.taxRateBp : null,
      hsnSac: b.charge?.hsnSac ?? null,
      lineDescription: b.charge?.lineDescription ?? null,
      roundOffEnabled: b.charge ? b.charge.roundOffEnabled : null,
      collectingEntityId: b.charge?.collectingEntityId ?? null,
      pricedOn: b.pricedOn ?? null,
      // I6 slice 7 (BR-BKG-06, OQ-219): a staff override of the defaulter block keeps its reason; the 0092 check bounds it.
      defaulterOverrideReason: b.defaulterOverrideReason ?? null,
      version: b.version,
      createdBy: this.actorUserId,
      updatedBy: this.actorUserId,
    });
  }

  async get(id: string, opts: { forUpdate?: boolean } = {}): Promise<Booking | null> {
    const q = this.select()
      .from(s.booking)
      .where(and(eq(s.booking.id, id), eq(s.booking.propertyId, this.propertyId)));
    const [r] = opts.forUpdate ? await q.for('update') : await q;
    return r ? toBooking(r) : null;
  }

  /** R25 m1: the bookings of the given ids in one read, no lock. */
  async getMany(ids: readonly string[]): Promise<Booking[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    const rows = await this.select()
      .from(s.booking)
      .where(and(inArray(s.booking.id, unique), eq(s.booking.propertyId, this.propertyId)));
    return rows.map(toBooking);
  }

  async update(b: Booking, expectedVersion: number, at: Date): Promise<boolean> {
    // The timestamp of the transition that changed the row; other timestamps stay as they were.
    const stamps = {
      ...(b.status === 'confirmed' || b.status === 'rejected' ? { decidedAt: at, decidedBy: this.actorUserId } : {}),
      ...(b.status === 'cancelled' ? { cancelledAt: at, cancelledBy: this.actorUserId } : {}),
      ...(b.status === 'checked_in' ? { checkedInAt: at } : {}),
      ...(b.status === 'completed' ? { completedAt: at } : {}),
      ...(b.status === 'no_show' ? { noShowAt: at } : {}),
    };
    const rows = await this.db
      .update(s.booking)
      .set({
        status: b.status,
        version: b.version,
        refundMinor: b.refundMinor,
        decisionReason: b.decisionReason,
        cancelInitiator: b.cancelInitiator,
        cancelReason: b.cancelReason,
        // I6 slice 4 (OQ-217): set once, never cleared.
        ...(b.paymentReversedAt ? { paymentReversedAt: b.paymentReversedAt } : {}),
        // I6 slice 5 (BR-BKG-05): the refund split, written with the cancellation or rejection.
        ...refundSplitColumns(b),
        ...stamps,
        updatedAt: at,
        updatedBy: this.actorUserId,
      })
      .where(
        and(eq(s.booking.id, b.id), eq(s.booking.propertyId, this.propertyId), eq(s.booking.version, expectedVersion)),
      )
      .returning({ id: s.booking.id });
    return rows.length === 1;
  }

  /**
   * Fix F13 (owner ruling R14, OQ-253): writes only the payment option and version of a held booking (optimistic on the version).
   * The database guard (migration 0100) allows exactly online <-> account_credit while held with no booking_payment row.
   */
  async switchPaymentOption(b: Booking, expectedVersion: number): Promise<boolean> {
    const rows = await this.db
      .update(s.booking)
      .set({
        paymentOption: b.paymentOption ?? null,
        version: b.version,
        updatedAt: sql`now()`,
        updatedBy: this.actorUserId,
      })
      .where(
        and(eq(s.booking.id, b.id), eq(s.booking.propertyId, this.propertyId), eq(s.booking.version, expectedVersion)),
      )
      .returning({ id: s.booking.id });
    return rows.length === 1;
  }

  async lockClosableOverlapping(amenityId: string, from: Date, to: Date): Promise<Booking[]> {
    const rows = await this.select()
      .from(s.booking)
      .where(
        and(
          eq(s.booking.amenityId, amenityId),
          eq(s.booking.propertyId, this.propertyId),
          inArray(s.booking.status, [...CLOSURE_CANCELLABLE_STATUSES]),
          lt(s.booking.startsAt, to),
          gt(s.booking.endsAt, from),
        ),
      )
      .orderBy(asc(s.booking.startsAt), asc(s.booking.id))
      .for('update');
    return rows.map(toBooking);
  }

  async voidReminders(bookingId: string, at: Date): Promise<void> {
    await this.db
      .update(s.bookingReminder)
      .set({ cancelledAt: at })
      .where(
        and(
          eq(s.bookingReminder.bookingId, bookingId),
          eq(s.bookingReminder.propertyId, this.propertyId),
          isNull(s.bookingReminder.sentAt),
          isNull(s.bookingReminder.cancelledAt),
        ),
      );
  }

  async list(filter: BookingListFilter, page: PageRequest): Promise<Page<Booking>> {
    const limit = CLAMP(page.limit);
    const conds: SQL[] = [eq(s.booking.propertyId, this.propertyId)];
    if (filter.amenityId) conds.push(eq(s.booking.amenityId, filter.amenityId));
    if (filter.memberId) conds.push(eq(s.booking.memberId, filter.memberId));
    if (filter.statuses && filter.statuses.length > 0) conds.push(inArray(s.booking.status, [...filter.statuses]));
    if (filter.startsFrom) conds.push(gte(s.booking.startsAt, filter.startsFrom));
    if (filter.startsBefore) conds.push(lt(s.booking.startsAt, filter.startsBefore));
    if (filter.endsAfter) conds.push(gt(s.booking.endsAt, filter.endsAfter));
    if (filter.endsOnOrBefore) conds.push(lte(s.booking.endsAt, filter.endsOnOrBefore));
    const desc = filter.order === 'desc';
    const cursor = decodeCursor(page.cursor, ['instant', 'uuid']);
    if (cursor) {
      conds.push(
        desc
          ? sql`(${s.booking.startsAt}, ${s.booking.id}) < (${cursor[0]}::timestamptz, ${cursor[1]}::uuid)`
          : sql`(${s.booking.startsAt}, ${s.booking.id}) > (${cursor[0]}::timestamptz, ${cursor[1]}::uuid)`,
      );
    }
    const rows = await this.select()
      .from(s.booking)
      .where(and(...conds))
      .orderBy(
        desc ? desc_(s.booking.startsAt) : asc(s.booking.startsAt),
        desc ? desc_(s.booking.id) : asc(s.booking.id),
      )
      .limit(limit + 1);
    const items = rows.slice(0, limit).map(toBooking);
    const last = items[items.length - 1];
    return {
      items,
      nextCursor: rows.length > limit && last ? encodeCursor(last.startsAt.toISOString(), last.id) : null,
    };
  }

  /**
   * OQ-53: slot-blocking bookings (held and not lapsed at `now`, pending approval, confirmed, checked in) whose own
   * period overlaps [from, to), buffers excluded (OQ-49). Same keyset order as `list`. Reads only.
   */
  async affectedByBlackout(
    input: { amenityId: string; from: Date; to: Date; now: Date },
    page: PageRequest,
  ): Promise<Page<Booking>> {
    const limit = CLAMP(page.limit);
    const blocking = or(
      // m4: derived from the shared set; only `held` carries the extra lapse condition (domain isBlockingBooking).
      inArray(
        s.booking.status,
        SLOT_BLOCKING_STATUSES.filter((status) => status !== 'held'),
      ),
      and(eq(s.booking.status, 'held'), or(isNull(s.booking.holdExpiresAt), gt(s.booking.holdExpiresAt, input.now))),
    );
    const conds: SQL[] = [
      eq(s.booking.propertyId, this.propertyId),
      eq(s.booking.amenityId, input.amenityId),
      lt(s.booking.startsAt, input.to),
      gt(s.booking.endsAt, input.from),
      sql`(${blocking})`,
    ];
    const cursor = decodeCursor(page.cursor, ['instant', 'uuid']);
    if (cursor) {
      conds.push(sql`(${s.booking.startsAt}, ${s.booking.id}) > (${cursor[0]}::timestamptz, ${cursor[1]}::uuid)`);
    }
    const rows = await this.select()
      .from(s.booking)
      .where(and(...conds))
      .orderBy(asc(s.booking.startsAt), asc(s.booking.id))
      .limit(limit + 1);
    const items = rows.slice(0, limit).map(toBooking);
    const last = items[items.length - 1];
    return {
      items,
      nextCursor: rows.length > limit && last ? encodeCursor(last.startsAt.toISOString(), last.id) : null,
    };
  }

  async expireStaleHolds(amenityId: string, now: Date): Promise<Booking[]> {
    const rows = await this.db
      .update(s.booking)
      .set({ status: 'expired', version: sql`${s.booking.version} + 1`, updatedAt: now, updatedBy: this.actorUserId })
      .where(
        and(
          eq(s.booking.amenityId, amenityId),
          eq(s.booking.propertyId, this.propertyId),
          eq(s.booking.status, 'held'),
          lte(s.booking.holdExpiresAt, now),
        ),
      )
      .returning({ ...getTableColumns(s.booking), blockedUntil: sql<Date>`upper(${s.booking.blockedDuring})` });
    return rows.map(toBooking);
  }

  async lock(keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      await this.db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
    }
  }

  async limitUsage(input: {
    unitId: string | null;
    memberId: string;
    now: Date;
    zone: string;
    window: { readonly from: Date; readonly to: Date };
  }): Promise<LimitUsage> {
    const blocking = [...LIMIT_COUNTED_STATUSES];
    const scope = [eq(s.booking.propertyId, this.propertyId), inArray(s.booking.status, blocking)];
    let unitActive = 0;
    if (input.unitId !== null) {
      const [u] = await this.db
        .select({ n: sql<number>`count(*)::int` })
        .from(s.booking)
        .where(and(...scope, eq(s.booking.unitId, input.unitId), gt(s.booking.endsAt, input.now)));
      unitActive = u?.n ?? 0;
    }
    const [m] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(s.booking)
      .where(and(...scope, eq(s.booking.memberId, input.memberId), gt(s.booking.endsAt, input.now)));
    const weekRows = await this.db
      .select({ startsAt: s.booking.startsAt, endsAt: s.booking.endsAt })
      .from(s.booking)
      .where(
        and(
          ...scope,
          eq(s.booking.memberId, input.memberId),
          gt(s.booking.endsAt, input.window.from),
          lt(s.booking.startsAt, input.window.to),
        ),
      );
    return {
      unitActive,
      memberActive: m?.n ?? 0,
      memberMinutesByWeek: weeklyMinutes(
        weekRows.map((r) => ({ startsAt: new Date(r.startsAt), endsAt: new Date(r.endsAt) })),
        input.zone,
      ),
    };
  }

  async addReminders(bookingId: string, reminders: readonly { offsetHours: number; dueAt: Date }[]): Promise<void> {
    if (reminders.length === 0) return;
    await this.db.insert(s.bookingReminder).values(
      reminders.map((r) => ({
        id: this.ids.next(),
        tenantId: this.tenantId,
        propertyId: this.propertyId,
        bookingId,
        offsetHours: r.offsetHours,
        dueAt: new Date(r.dueAt.getTime()),
      })),
    );
  }
}

/**
 * Tenant-wide reminder access for the scheduled dispatcher (BKG-10). The reminder row and its booking are locked in one
 * statement with SKIP LOCKED: a replica that finds a row locked skips it, so two replicas never dispatch one reminder.
 */
export class DrizzleReminderJobRepository implements ReminderJobRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly actorUserId: string | null,
  ) {}

  async claimDue(now: Date, limit: number): Promise<DueReminder[]> {
    const { rows } = await this.db.execute<{
      id: string;
      tenant_id: string;
      property_id: string;
      booking_id: string;
      offset_hours: number;
      due_at: Date;
      booking_status: string;
      amenity_id: string;
      member_id: string;
      starts_at: Date;
      ends_at: Date;
    }>(sql`
      SELECT r.id, r.tenant_id, r.property_id, r.booking_id, r.offset_hours, r.due_at,
             b.status AS booking_status, b.amenity_id, b.member_id, b.starts_at, b.ends_at
        FROM bookings.booking_reminder r
        JOIN bookings.booking b
          ON b.tenant_id = r.tenant_id AND b.property_id = r.property_id AND b.id = r.booking_id
       WHERE r.sent_at IS NULL AND r.cancelled_at IS NULL AND r.due_at <= ${now}
       ORDER BY r.due_at, r.id
       LIMIT ${limit}
         FOR UPDATE OF r, b SKIP LOCKED`);
    return rows.map((r) => ({
      id: r.id,
      tenantId: r.tenant_id,
      propertyId: r.property_id,
      bookingId: r.booking_id,
      offsetHours: Number(r.offset_hours),
      dueAt: new Date(r.due_at),
      bookingStatus: r.booking_status as BookingState,
      amenityId: r.amenity_id,
      memberId: r.member_id,
      startsAt: new Date(r.starts_at),
      endsAt: new Date(r.ends_at),
    }));
  }

  async markSent(reminderId: string, at: Date): Promise<void> {
    await this.db.update(s.bookingReminder).set({ sentAt: at }).where(eq(s.bookingReminder.id, reminderId));
  }

  async void(reminderId: string, at: Date): Promise<void> {
    await this.db.update(s.bookingReminder).set({ cancelledAt: at }).where(eq(s.bookingReminder.id, reminderId));
  }
}

/** Tenant-wide hold access for the stale-hold sweep (BKG-04). Rows are locked SKIP LOCKED, as the reminders are. */
export class DrizzleHoldJobRepository implements HoldJobRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly actorUserId: string | null,
  ) {}

  async claimLapsed(now: Date, limit: number): Promise<Booking[]> {
    const rows = await this.db
      .select({ ...getTableColumns(s.booking), blockedUntil: sql<Date>`upper(${s.booking.blockedDuring})` })
      .from(s.booking)
      .where(and(eq(s.booking.status, 'held'), lte(s.booking.holdExpiresAt, now)))
      .orderBy(asc(s.booking.holdExpiresAt), asc(s.booking.id))
      .limit(limit)
      .for('update', { skipLocked: true });
    return rows.map(toBooking);
  }

  async update(b: Booking, expectedVersion: number, at: Date): Promise<boolean> {
    const rows = await this.db
      .update(s.booking)
      .set({ status: b.status, version: expectedVersion + 1, updatedAt: at, updatedBy: this.actorUserId })
      .where(
        and(eq(s.booking.id, b.id), eq(s.booking.propertyId, b.propertyId), eq(s.booking.version, expectedVersion)),
      )
      .returning({ id: s.booking.id });
    return rows.length === 1;
  }
}

/**
 * I6 slice 5 (OQ-222): the pending-at-start sweep over the tenant (RLS-scoped; every property of the tenant): paid bookings still
 * pending approval whose start has passed, and their rejection.
 */
export class DrizzlePendingStartJobRepository implements PendingStartJobRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly actorUserId: string | null,
  ) {}

  async claimStarted(now: Date, limit: number): Promise<Booking[]> {
    const rows = await this.db
      .select({ ...getTableColumns(s.booking), blockedUntil: sql<Date>`upper(${s.booking.blockedDuring})` })
      .from(s.booking)
      .where(
        and(
          eq(s.booking.tenantId, this.tenantId),
          eq(s.booking.status, 'pending_approval'),
          isNotNull(s.booking.paymentOption),
          // F8 (arch m4): the charge snapshot the domain rejection needs (0092 makes it present with the option; stated here so
          // the claim never takes a row the domain would refuse and a batch never stalls on it).
          isNotNull(s.booking.totalMinor),
          isNotNull(s.booking.collectingEntityId),
          lte(s.booking.startsAt, now),
        ),
      )
      .orderBy(asc(s.booking.startsAt), asc(s.booking.id))
      .limit(limit)
      .for('update', { skipLocked: true });
    return rows.map(toBooking);
  }

  async update(b: Booking, expectedVersion: number, at: Date): Promise<boolean> {
    const rows = await this.db
      .update(s.booking)
      .set({
        status: b.status,
        version: b.version,
        refundMinor: b.refundMinor,
        decisionReason: b.decisionReason,
        cancelInitiator: b.cancelInitiator,
        ...refundSplitColumns(b),
        decidedAt: at,
        decidedBy: this.actorUserId,
        updatedAt: at,
        updatedBy: this.actorUserId,
      })
      .where(
        and(eq(s.booking.id, b.id), eq(s.booking.propertyId, b.propertyId), eq(s.booking.version, expectedVersion)),
      )
      .returning({ id: s.booking.id });
    return rows.length === 1;
  }
}

/** I6 slice 5 (OQ-210): the payment decisions of a booking, read tenant-wide (RLS) by the scheduled sweep. */
export class DrizzleTenantBookingPaymentReader {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
  ) {}

  async ofBooking(bookingId: string): Promise<BookingPaymentRow[]> {
    const rows = await this.db
      .select()
      .from(s.bookingPayment)
      .where(and(eq(s.bookingPayment.bookingId, bookingId), eq(s.bookingPayment.tenantId, this.tenantId)))
      .orderBy(asc(s.bookingPayment.createdAt), asc(s.bookingPayment.id));
    return rows.map(toBookingPayment);
  }
}

/** I6 slice 4 (OQ-216, migration 0094): the money decisions of bookings, append-only (insert and read only). */
export class DrizzleBookingPaymentRepository implements BookingPaymentRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorUserId: string | null,
  ) {}

  async forPayment(paymentId: string): Promise<BookingPaymentRow | null> {
    const [r] = await this.db
      .select()
      .from(s.bookingPayment)
      .where(and(eq(s.bookingPayment.paymentId, paymentId), eq(s.bookingPayment.propertyId, this.propertyId)));
    return r ? toBookingPayment(r) : null;
  }

  async ofBooking(bookingId: string): Promise<BookingPaymentRow[]> {
    const rows = await this.db
      .select()
      .from(s.bookingPayment)
      .where(and(eq(s.bookingPayment.bookingId, bookingId), eq(s.bookingPayment.propertyId, this.propertyId)))
      .orderBy(asc(s.bookingPayment.createdAt), asc(s.bookingPayment.id));
    return rows.map(toBookingPayment);
  }

  async insert(row: BookingPaymentRow): Promise<void> {
    await this.db.insert(s.bookingPayment).values({
      id: row.id,
      tenantId: this.tenantId,
      propertyId: this.propertyId,
      bookingId: row.bookingId,
      paymentId: row.paymentId,
      reservationId: row.reservationId,
      accountId: row.accountId,
      amountMinor: row.amountMinor,
      source: row.source,
      outcome: row.outcome,
      reason: row.reason,
      createdBy: this.actorUserId,
      updatedBy: this.actorUserId,
      version: 1,
    });
  }
}

const toBookingPayment = (r: typeof s.bookingPayment.$inferSelect): BookingPaymentRow => ({
  id: r.id,
  bookingId: r.bookingId,
  paymentId: r.paymentId,
  reservationId: r.reservationId,
  accountId: r.accountId,
  amountMinor: BigInt(r.amountMinor),
  source: r.source as BookingPaymentRow['source'],
  outcome: r.outcome as BookingPaymentRow['outcome'],
  reason: r.reason,
});

const toBookingDeposit = (r: typeof s.bookingDeposit.$inferSelect): BookingDepositRow => ({
  id: r.id,
  tenantId: r.tenantId,
  propertyId: r.propertyId,
  bookingId: r.bookingId,
  accountId: r.accountId,
  state: r.state as BookingDepositRow['state'],
  heldMinor: BigInt(r.heldMinor),
  releasedMinor: BigInt(r.releasedMinor),
  deductedMinor: BigInt(r.deductedMinor),
  reason: r.reason,
  decidedBy: r.decidedBy as BookingDepositRow['decidedBy'],
  decidedAt: r.decidedAt,
  decidedByUserId: r.decidedByUser,
});

/**
 * I6 slice 8 (BKG-12, OQ-220, migration 0108): the deposit decisions, append-only (insert and read only). `propertyId` null for the
 * tenant-wide sweep (RLS on the tenant); a request reads its own property only.
 */
export class DrizzleBookingDepositRepository implements BookingDepositRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly propertyId: string | null,
    private readonly actorUserId: string | null,
  ) {}

  async ofBookings(bookingIds: readonly string[]): Promise<BookingDepositRow[]> {
    if (bookingIds.length === 0) return [];
    const rows = await this.db
      .select()
      .from(s.bookingDeposit)
      .where(
        and(
          eq(s.bookingDeposit.tenantId, this.tenantId),
          inArray(s.bookingDeposit.bookingId, [...bookingIds]),
          ...(this.propertyId ? [eq(s.bookingDeposit.propertyId, this.propertyId)] : []),
        ),
      );
    return rows.map(toBookingDeposit);
  }

  async insert(row: BookingDepositRow): Promise<void> {
    await this.db.insert(s.bookingDeposit).values({
      id: row.id,
      tenantId: this.tenantId,
      propertyId: row.propertyId,
      bookingId: row.bookingId,
      accountId: row.accountId,
      state: row.state,
      heldMinor: row.heldMinor,
      releasedMinor: row.releasedMinor,
      deductedMinor: row.deductedMinor,
      reason: row.reason,
      decidedBy: row.decidedBy,
      decidedByUser: row.decidedByUserId,
      decidedAt: row.decidedAt,
      createdBy: this.actorUserId,
      updatedBy: this.actorUserId,
      version: 1,
    });
  }
}

/**
 * I6 slice 8 (OQ-220): the flag-off deposit sweep's claim, tenant-wide (RLS): paid bookings in a releasable status whose end has
 * passed on the injected clock, with a deposit, a payment decision that placed them and no deposit decision, oldest end first,
 * locked FOR UPDATE SKIP LOCKED (a staff release holds the same row lock, so the two run one after the other).
 */
export class DrizzleDepositSweepJobRepository implements DepositSweepJobRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly ids?: IdGenerator,
  ) {}

  /** Ended (on the injected clock) paid bookings of the tenant in a releasable status with an undecided deposit. */
  private endedPaidUndecided(now: Date) {
    return [
      eq(s.booking.tenantId, this.tenantId),
      inArray(s.booking.status, ['confirmed', 'checked_in', 'completed', 'no_show']),
      gt(s.booking.depositMinor, 0n),
      isNotNull(s.booking.paymentOption),
      isNotNull(s.booking.totalMinor),
      isNotNull(s.booking.collectingEntityId),
      lte(s.booking.endsAt, now),
      sql`NOT EXISTS (SELECT 1 FROM ${s.bookingDeposit} d
                       WHERE d.tenant_id = ${s.booking.tenantId} AND d.booking_id = ${s.booking.id})`,
      sql`EXISTS (SELECT 1 FROM ${s.bookingPayment} p
                   WHERE p.tenant_id = ${s.booking.tenantId} AND p.booking_id = ${s.booking.id}
                     AND p.outcome IN ('confirmed', 'pending_approval'))`,
    ];
  }

  async claimEnded(now: Date, limit: number, after?: DepositSweepCursor): Promise<Booking[]> {
    const rows = await this.db
      .select({ ...getTableColumns(s.booking), blockedUntil: sql<Date>`upper(${s.booking.blockedDuring})` })
      .from(s.booking)
      .where(
        and(
          ...this.endedPaidUndecided(now),
          // F8 (arch m3): past the cursor, in the order of the claim (end, then id).
          after
            ? sql`(${s.booking.endsAt}, ${s.booking.id}) > (${after.endsAt.toISOString()}::timestamptz, ${after.id}::uuid)`
            : undefined,
        ),
      )
      .orderBy(asc(s.booking.endsAt), asc(s.booking.id))
      .limit(limit)
      .for('update', { skipLocked: true });
    return rows.map(toBooking);
  }

  /**
   * OQ-300 (R35, fix F2): ended paid undecided deposits not yet alerted, past their property's stored N days (the default where the
   * property stores none): end + N days < now (exactly N days is not yet due, as depositDecisionOverdue), oldest due first.
   */
  async undecidedPastDue(now: Date, defaultDays: number, limit: number): Promise<UndecidedDeposit[]> {
    const days = sql<number>`COALESCE(${s.propertySetting.depositDecisionAlertDays}, ${defaultDays}::integer)`;
    const dueAt = sql`${s.booking.endsAt} + make_interval(days => ${days})`;
    const rows = await this.db
      .select({
        bookingId: s.booking.id,
        propertyId: s.booking.propertyId,
        endsAt: s.booking.endsAt,
        alertDays: days.mapWith(Number),
      })
      .from(s.booking)
      .leftJoin(
        s.propertySetting,
        and(eq(s.propertySetting.tenantId, s.booking.tenantId), eq(s.propertySetting.propertyId, s.booking.propertyId)),
      )
      .where(
        and(
          ...this.endedPaidUndecided(now),
          sql`${dueAt} < ${now.toISOString()}::timestamptz`,
          sql`NOT EXISTS (SELECT 1 FROM ${s.depositUndecidedAlert} m
                           WHERE m.tenant_id = ${s.booking.tenantId} AND m.booking_id = ${s.booking.id})`,
        ),
      )
      .orderBy(dueAt, asc(s.booking.id))
      .limit(limit);
    return rows;
  }

  /** OQ-300: one marker per deposit (unique tenant and booking); a deposit marked before is not answered again. */
  async markUndecidedAlerted(rows: readonly UndecidedDeposit[], now: Date): Promise<string[]> {
    if (rows.length === 0) return [];
    const ids = this.ids;
    if (!ids) throw new Error('the deposit sweep repository has no id generator');
    const inserted = await this.db
      .insert(s.depositUndecidedAlert)
      .values(
        rows.map((r) => ({
          id: ids.next(),
          tenantId: this.tenantId,
          propertyId: r.propertyId,
          bookingId: r.bookingId,
          alertedAt: now,
        })),
      )
      .onConflictDoNothing()
      .returning({ bookingId: s.depositUndecidedAlert.bookingId });
    return inserted.map((r) => r.bookingId);
  }
}

/** ADR-0006 inbox of the bookings context (tenant-scoped by RLS). */
export class DrizzleInboxRepository implements BookingInbox {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
  ) {}

  async seen(consumer: string, eventId: string): Promise<boolean> {
    const rows = await this.db
      .select({ eventId: s.inboxEvent.eventId })
      .from(s.inboxEvent)
      .where(and(eq(s.inboxEvent.consumer, consumer), eq(s.inboxEvent.eventId, eventId)));
    return rows.length > 0;
  }

  async record(consumer: string, eventId: string, tenantId: string): Promise<void> {
    if (tenantId !== this.tenantId) throw new Error('inbox record for another tenant');
    await this.db.insert(s.inboxEvent).values({ consumer, eventId, tenantId }).onConflictDoNothing();
  }
}

export class DrizzleSettingsRepository implements SettingsRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorUserId: string | null,
    private readonly ids: IdGenerator,
  ) {}

  async get() {
    const [r] = await this.db.select().from(s.propertySetting).where(eq(s.propertySetting.propertyId, this.propertyId));
    if (!r) return null;
    return {
      reminderOffsetsHours: r.reminderOffsetsHours.map(Number).sort((a, b) => b - a),
      graceMinutes: r.graceMinutes,
      holdMinutes: r.holdMinutes,
      version: r.version,
    };
  }

  async save(
    v: { reminderOffsetsHours: readonly number[]; graceMinutes: number; holdMinutes: number },
    expectedVersion: number,
  ): Promise<boolean> {
    const values = {
      reminderOffsetsHours: [...v.reminderOffsetsHours],
      graceMinutes: v.graceMinutes,
      holdMinutes: v.holdMinutes,
    };
    if (expectedVersion === 0) {
      const rows = await this.db
        .insert(s.propertySetting)
        .values({
          id: this.ids.next(),
          tenantId: this.tenantId,
          propertyId: this.propertyId,
          ...values,
          version: 1,
          createdBy: this.actorUserId,
          updatedBy: this.actorUserId,
        })
        .onConflictDoNothing()
        .returning({ id: s.propertySetting.id });
      return rows.length === 1;
    }
    const rows = await this.db
      .update(s.propertySetting)
      .set({ ...values, version: expectedVersion + 1, updatedAt: sql`now()`, updatedBy: this.actorUserId })
      .where(and(eq(s.propertySetting.propertyId, this.propertyId), eq(s.propertySetting.version, expectedVersion)))
      .returning({ id: s.propertySetting.id });
    return rows.length === 1;
  }
}
