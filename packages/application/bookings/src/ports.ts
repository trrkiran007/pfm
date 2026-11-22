import type {
  AccessDenialLog,
  AuditRecorder,
  EventOutbox,
  IdempotencyLedger,
  Page,
  PageRequest,
} from '@propsquare/application-kernel';
import type {
  ActiveBooking,
  Amenity,
  AmenityStatus,
  Blackout,
  Booking,
  BookingSettings,
  BookingState,
  CancellationTier,
  LimitUsage,
  OccupancyType,
  PriceTable,
  WeeklyWindow,
} from '@propsquare/domain-bookings';
import type { Clock, IdGenerator, Result, DomainError } from '@propsquare/shared-kernel';

/** Property facts from the tenancy published query (ADR-0005): existence and the timezone of booking times. */
export interface PropertyDirectory {
  /** `hasUnits`: a residential property with units (a booking then names its unit). */
  find(tenantId: string, propertyId: string): Promise<{ readonly timezone: string; readonly hasUnits: boolean } | null>;
}

/**
 * Published queries of residency (ADR-0005), declared structurally so this context never imports residency
 * internals. Composition binds them to residency's `bookingEligibility` and `memberIdForUser` (I3).
 */
export interface BookingMembers {
  bookingEligibility(input: {
    tenantId: string;
    propertyId: string;
    memberId: string;
    unitId: string | null;
    /** Property-local date (YYYY-MM-DD) on which the occupancy must be active. */
    onDate: string;
  }): Promise<{
    readonly memberId: string;
    readonly memberStatus: 'invited' | 'active' | 'suspended' | 'archived';
    readonly occupancy: { readonly type: OccupancyType; readonly isPrimary: boolean } | null;
  } | null>;
  memberIdForUser(input: { tenantId: string; propertyId: string; userId: string }): Promise<string | null>;
}

/** ORG-04 module state from tenancy. Checked after authorisation so denied attempts stay audited 404s. */
export interface ModuleReader {
  isEnabled(tenantId: string, propertyId: string, module: 'amenities' | 'booking'): Promise<boolean>;
}

/** P1 feature flags from tenancy (Q-12). */
export interface FeatureFlagReader {
  isEnabled(tenantId: string, key: 'amn.structure_link' | 'bkg.attendance'): Promise<boolean>;
}

/**
 * AMN-13: ancestry of property-registry structure nodes (root to node, inclusive), for the nodes of this
 * property only. Unknown or foreign nodes are omitted. Published query of property-registry (ADR-0005).
 */
export interface StructureDirectory {
  ancestry(tenantId: string, propertyId: string, nodeIds: readonly string[]): Promise<Record<string, string[]>>;
}

/** SHA-256 hex of a canonical text (node:crypto lives in the infrastructure layer, not in application code). */
export interface TermsDigest {
  sha256Hex(text: string): string;
}

export interface AmenityRepository {
  get(id: string, opts?: { forUpdate?: boolean }): Promise<Amenity | null>;
  /** Amenities of the property ordered by name, optionally by status; keyset paginated. */
  list(filter: { statuses?: readonly AmenityStatus[] }, page: PageRequest): Promise<Page<Amenity>>;
  all(): Promise<Amenity[]>;
  insert(a: Amenity): Promise<void>;
  /** Optimistic: false when the stored version is not `expectedVersion`. */
  update(a: Amenity, expectedVersion: number): Promise<boolean>;
}

export interface ScheduleRepository {
  list(amenityId: string): Promise<WeeklyWindow[]>;
  replace(amenityId: string, windows: readonly WeeklyWindow[]): Promise<void>;
}

export interface BlackoutRepository {
  list(amenityId: string): Promise<Blackout[]>;
  get(id: string): Promise<(Blackout & { readonly amenityId: string }) | null>;
  insert(amenityId: string, b: Blackout): Promise<void>;
  delete(id: string): Promise<void>;
}

export interface PriceRepository {
  /** Null when no rule has been stored: the amenity is free. */
  get(amenityId: string): Promise<PriceTable | null>;
  replace(amenityId: string, t: PriceTable): Promise<void>;
}

export interface PolicyRepository {
  get(amenityId: string): Promise<CancellationTier[] | null>;
  replace(amenityId: string, tiers: readonly CancellationTier[]): Promise<void>;
}

/** Filters for booking lists. Instants are half-open on `startsAt`; `endsAfter` and `endsOnOrBefore` split upcoming and past. */
export interface BookingListFilter {
  readonly amenityId?: string | undefined;
  readonly memberId?: string | undefined;
  readonly statuses?: readonly BookingState[] | undefined;
  readonly startsFrom?: Date | undefined;
  readonly startsBefore?: Date | undefined;
  readonly endsAfter?: Date | undefined;
  readonly endsOnOrBefore?: Date | undefined;
  readonly order?: 'asc' | 'desc' | undefined;
}

export interface BookingRepository {
  /** Bookings of the amenity that could block time in [from, to) (any status; the domain filters). */
  overlapping(amenityId: string, from: Date, to: Date): Promise<ActiveBooking[]>;
  /** Blocking bookings that start after `now` (approval and amenity mode changes). */
  countFutureBlocking(amenityId: string, now: Date): Promise<number>;
  /** Writes a new booking. A violated exclusion constraint surfaces as BOOKING_SLOT_TAKEN (BR-BKG-01). */
  insert(b: Booking): Promise<void>;
  /** One booking; `forUpdate` takes the row lock for a lifecycle write (slice 4: the race between two writers). */
  get(id: string, opts?: { forUpdate?: boolean }): Promise<Booking | null>;
  /**
   * Optimistic update of a lifecycle write: the stored version must be `expectedVersion` (false otherwise). Stamps the
   * timestamp of the transition that changed the row (decided, cancelled, checked-in, completed, no-show) with `at`.
   */
  update(b: Booking, expectedVersion: number, at: Date): Promise<boolean>;
  /**
   * AMN-09: the blocking bookings (held, pending approval, confirmed) whose own time overlaps [from, to), locked
   * FOR UPDATE in one statement so a concurrent write waits for the closure to commit.
   */
  lockBlockingOverlapping(amenityId: string, from: Date, to: Date): Promise<Booking[]>;
  /** BKG-10: marks the booking's unsent reminders as cancelled, so the worker sends none (slice 5 re-checks too). */
  voidReminders(bookingId: string, at: Date): Promise<void>;
  /** Keyset-paginated list (starts, then id). */
  list(filter: BookingListFilter, page: PageRequest): Promise<Page<Booking>>;
  /** BKG-04 step 2: expires held bookings of the amenity whose hold has lapsed at `now`. Returns the count. */
  expireStaleHolds(amenityId: string, now: Date): Promise<number>;
  /** Transaction-scoped advisory locks, taken in the given (ascending) order to avoid deadlocks (BR-BKG-04). */
  lock(keys: readonly string[]): Promise<void>;
  /** BR-BKG-04 usage: active bookings (ending after `now`) of the unit and member, and member minutes per local week in the window. */
  limitUsage(input: {
    unitId: string | null;
    memberId: string;
    now: Date;
    zone: string;
    /** Bookings that could share a local week with the request; the caller passes a superset (one week either side). */
    window: { readonly from: Date; readonly to: Date };
  }): Promise<LimitUsage>;
  /** BKG-10: reminder rows of a confirmed booking (due instants computed by the caller). */
  addReminders(bookingId: string, reminders: readonly { offsetHours: number; dueAt: Date }[]): Promise<void>;
}

export interface SettingsRepository {
  /** The stored settings with their version, or null when the property has none yet. */
  get(): Promise<(BookingSettings & { readonly version: number }) | null>;
  /** Insert (expectedVersion 0) or update (expectedVersion = stored version); false when stale. */
  save(s: BookingSettings, expectedVersion: number): Promise<boolean>;
}

/** Everything one bookings transaction can touch (its own schema only). */
export interface BookingsTx {
  /** The context's idempotency ledger on this transaction (ADR-0007): claim and response commit with the effect. */
  readonly idempotency: IdempotencyLedger;
  readonly amenities: AmenityRepository;
  readonly schedules: ScheduleRepository;
  readonly blackouts: BlackoutRepository;
  readonly prices: PriceRepository;
  readonly policies: PolicyRepository;
  readonly bookings: BookingRepository;
  readonly settings: SettingsRepository;
  readonly audit: AuditRecorder;
  readonly outbox: EventOutbox;
}

export interface BookingsScope {
  readonly tenantId: string;
  readonly propertyId: string;
  readonly userId?: string | null;
}

/** A completed idempotent response as stored by the ledger (ADR-0007). */
export interface StoredIdempotency {
  readonly requestHash: string;
  /** Null while the first request is still in progress. */
  readonly statusCode: number | null;
  readonly response: unknown;
}

export interface BookingsUnitOfWork {
  run<T>(scope: BookingsScope, fn: (tx: BookingsTx) => Promise<T>): Promise<T>;
  /**
   * Read-only lookup of a key's stored claim, before any cross-context read (so a replay never waits on a pool
   * connection held by a booking transaction). Null when the key is unused or its claim has expired.
   */
  storedIdempotency(scope: { tenantId: string; propertyId: string }, actorId: string, key: string): Promise<StoredIdempotency | null>;
}

export interface BookingsDeps {
  readonly uow: BookingsUnitOfWork;
  readonly denials: AccessDenialLog;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly properties: PropertyDirectory;
  readonly modules: ModuleReader;
  readonly flags: FeatureFlagReader;
  readonly structure: StructureDirectory;
  readonly digest: TermsDigest;
  readonly members: BookingMembers;
}

export type R<T> = Promise<Result<T, DomainError>>;
