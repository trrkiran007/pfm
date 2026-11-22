import type { AccessDenialLog, AuditRecorder, EventOutbox, Page, PageRequest } from '@propsquare/application-kernel';
import type {
  ActiveBooking,
  Amenity,
  AmenityStatus,
  Blackout,
  BookingSettings,
  CancellationTier,
  PriceTable,
  WeeklyWindow,
} from '@propsquare/domain-bookings';
import type { Clock, IdGenerator, Result, DomainError } from '@propsquare/shared-kernel';

/** Property facts from the tenancy published query (ADR-0005): existence and the timezone of booking times. */
export interface PropertyDirectory {
  find(tenantId: string, propertyId: string): Promise<{ readonly timezone: string } | null>;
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

export interface BookingRepository {
  /** Bookings of the amenity that could block time in [from, to) (any status; the domain filters). */
  overlapping(amenityId: string, from: Date, to: Date): Promise<ActiveBooking[]>;
  /** Blocking bookings that start after `now` (approval and amenity mode changes). */
  countFutureBlocking(amenityId: string, now: Date): Promise<number>;
}

export interface SettingsRepository {
  /** The stored settings with their version, or null when the property has none yet. */
  get(): Promise<(BookingSettings & { readonly version: number }) | null>;
  /** Insert (expectedVersion 0) or update (expectedVersion = stored version); false when stale. */
  save(s: BookingSettings, expectedVersion: number): Promise<boolean>;
}

/** Everything one bookings transaction can touch (its own schema only). */
export interface BookingsTx {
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

export interface BookingsUnitOfWork {
  run<T>(scope: BookingsScope, fn: (tx: BookingsTx) => Promise<T>): Promise<T>;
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
}

export type R<T> = Promise<Result<T, DomainError>>;
