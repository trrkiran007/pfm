import type { AccessDenialLog, AuditRecorder, EventOutbox, Page, PageRequest } from '@propsquare/application-kernel';
import type {
  Allotment,
  EntitlementRow,
  NodeKind,
  ParkingSpace,
  StructureLevel,
  StructureNode,
  Unit,
  UnitType,
} from '@propsquare/domain-property-registry';
import type { Clock, DomainError, IdGenerator, Result } from '@propsquare/shared-kernel';

/** Tenant plan limits read from the tenancy context (ORG-06). Structural port, bound in the composition root. */
export interface PlanLimitsReader {
  /** Unit limit of the tenant's plan; null when the plan is unlimited or unknown. */
  unitLimit(tenantId: string): Promise<number | null>;
}

/** Effective feature flags from the tenancy context (Q-12). */
export interface FeatureFlagReader {
  isEnabled(tenantId: string, key: 'prk.bulk_generation'): Promise<boolean>;
}

/** Property existence check through the tenancy published query (ADR-0005). */
export interface PropertyDirectory {
  exists(tenantId: string, propertyId: string): Promise<boolean>;
}

/** ORG-04 module state from the tenancy context; checked after authorisation so attempts stay audited 404s. */
export interface ModuleReader {
  isEnabled(
    tenantId: string,
    propertyId: string,
    module: 'structure' | 'parking' | 'members' | 'billing',
  ): Promise<boolean>;
}

export interface NodeFilter {
  readonly parentId?: string | null;
  readonly level?: number;
  /** Only nodes whose path starts with this prefix (descendants of a node, the node itself included). */
  readonly pathPrefix?: string;
}

export interface StructureRepository {
  levels(): Promise<StructureLevel[]>;
  /** Replace the level names of the property (PRP-01). */
  replaceLevels(levels: readonly StructureLevel[]): Promise<void>;
  nodeCountsByLevel(): Promise<Record<number, number>>;
  node(id: string): Promise<StructureNode | null>;
  /** Every node of the property (for ancestry, roll-up and lookups). */
  allNodes(): Promise<StructureNode[]>;
  nodes(filter: NodeFilter, page: PageRequest): Promise<Page<StructureNode>>;
  insertNode(n: StructureNode): Promise<void>;
  /** Optimistic update; false when the version is stale. */
  updateNode(n: StructureNode, expectedVersion: number): Promise<boolean>;
}

export interface UnitTypeRepository {
  list(): Promise<UnitType[]>;
  get(id: string): Promise<UnitType | null>;
  insert(t: UnitType): Promise<void>;
  update(t: UnitType, expectedVersion: number): Promise<boolean>;
  /** Units of this type (guards kind changes). */
  unitCount(id: string): Promise<number>;
}

export interface UnitFilter {
  readonly code?: string;
  /** Node ids of the subtree root; the unit's node path must start with the root's path. */
  readonly pathPrefix?: string;
  readonly unitTypeId?: string;
  readonly status?: string;
  /** Exclude parking spaces (flats list) when true. */
  readonly excludeParking?: boolean;
  /** Only these unit ids (occupant-name filter, PRP-06); an empty list matches nothing. */
  readonly unitIds?: readonly string[];
}

export interface UnitRepository {
  get(id: string): Promise<Unit | null>;
  getMany(ids: readonly string[]): Promise<Unit[]>;
  list(filter: UnitFilter, page: PageRequest): Promise<Page<Unit>>;
  /** Lower-case codes of every unit of the property. */
  codes(): Promise<string[]>;
  insert(u: Unit): Promise<void>;
  update(u: Unit, expectedVersion: number): Promise<boolean>;
  /** Units of the tenant, all properties (ORG-06). */
  countForTenant(): Promise<number>;
  /** Plan-limit serialisation (ORG-06): transaction-scoped advisory lock per tenant. */
  lockTenantForLimits(): Promise<void>;
  /** Ids of the given units that exist in this property (residency validation). */
  existingIds(ids: readonly string[]): Promise<string[]>;
  /** Units whose code matches one of the given codes (case-insensitive), with their ids. */
  idsByCodes(codes: readonly string[]): Promise<Array<{ readonly id: string; readonly code: string }>>;
  /** M2 / B2: row locks on the given units (null = every unit of the property), taken in ascending id order. */
  lock(ids: readonly string[] | null): Promise<void>;
}

export interface ParkingSpaceRecord {
  readonly space: ParkingSpace;
  readonly code: string;
}

export interface ParkingRepository {
  /** Space with its unit code, or null. Locks the row when `forUpdate` is set. */
  getSpace(unitId: string, opts?: { forUpdate?: boolean }): Promise<ParkingSpaceRecord | null>;
  /** Spaces of the property with their codes, for the draw and listings. */
  spaces(filter: { status?: string; servingTowerId?: string }, page: PageRequest): Promise<Page<ParkingSpaceRecord>>;
  allSpaces(): Promise<ParkingSpaceRecord[]>;
  /** BR-PRK-08: the unit ids of the property's parking spaces, in one statement (the unit facts read it). */
  spaceUnitIds(): Promise<string[]>;
  insertSpace(r: ParkingSpaceRecord): Promise<void>;
  updateSpace(space: ParkingSpace, expectedVersion: number): Promise<boolean>;
  setServingTowers(spaceUnitId: string, towerIds: readonly string[]): Promise<void>;
  /** M2: row locks on the given spaces (null = every space of the property), taken in ascending id order. */
  lockSpaces(unitIds: readonly string[] | null): Promise<void>;
  entitlements(): Promise<EntitlementRow[]>;
  replaceEntitlements(rows: readonly EntitlementRow[]): Promise<void>;
}

export interface AllotmentRepository {
  get(id: string, opts?: { forUpdate?: boolean }): Promise<Allotment | null>;
  /** Every active allotment of the property (B2: the allotments flats already hold). */
  activeAll(): Promise<Allotment[]>;
  /** Active allotment of a space, if any. */
  activeForSpace(spaceUnitId: string): Promise<Allotment | null>;
  /** Active allotments of the given spaces. */
  activeForSpaces(spaceUnitIds: readonly string[]): Promise<Allotment[]>;
  list(filter: { activeOnly: boolean; unitId?: string }, page: PageRequest): Promise<Page<Allotment>>;
  insert(a: Allotment): Promise<void>;
  /** Optimistic and guarded: only an active allotment at `expectedVersion` changes; false otherwise (M2). */
  update(a: Allotment, expectedVersion: number): Promise<boolean>;
  /** Allotments active at `asOf` (allotted on or before, not yet released), optionally for some flats. */
  atTime(asOf: Date, unitIds: readonly string[] | null): Promise<Allotment[]>;
}

export interface DrawRunRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly status: 'previewed' | 'confirmed';
  readonly algorithm: string;
  readonly seed: number;
  readonly rules: { readonly towerIds: readonly string[]; readonly excludedUnitIds: readonly string[] };
  readonly snapshot: unknown;
  readonly result: unknown;
  readonly excludedUnitIds: readonly string[];
  readonly createdAt: string;
  readonly confirmedAt: string | null;
}

export interface DrawRunRepository {
  get(id: string, opts?: { forUpdate?: boolean }): Promise<DrawRunRecord | null>;
  insert(r: DrawRunRecord): Promise<void>;
  /** Only previewed runs may be confirmed; the database refuses any change to a confirmed run. */
  confirm(r: DrawRunRecord): Promise<void>;
}

/** Everything one property-registry transaction can touch (its own schema only). */
export interface RegistryTx {
  readonly structure: StructureRepository;
  readonly unitTypes: UnitTypeRepository;
  readonly units: UnitRepository;
  readonly parking: ParkingRepository;
  readonly allotments: AllotmentRepository;
  readonly runs: DrawRunRepository;
  readonly audit: AuditRecorder;
  readonly outbox: EventOutbox;
}

/**
 * Transaction scope. `propertyId` is the property every repository query filters by. Row-level
 * security also scopes to it, except for `tenantWide` work (plan-limit counts across properties).
 */
export interface RegistryScope {
  readonly tenantId: string;
  readonly propertyId: string | null;
  readonly userId?: string | null;
  readonly tenantWide?: boolean;
}

export interface RegistryUnitOfWork {
  run<T>(scope: RegistryScope, fn: (tx: RegistryTx) => Promise<T>): Promise<T>;
}

/** One occupancy of a unit with the occupant's name (PRP-07), as read from residency. */
export interface OccupantRef {
  readonly occupancyId: string;
  readonly memberId: string;
  readonly memberName: string;
  readonly type: string;
  readonly isPrimary: boolean;
  readonly startDate: string;
  readonly endDate: string | null;
}

/** PRP-07: one invoice of a unit as the unit detail shows it. The number is display data only (ADR-0008). */
export interface UnitInvoiceRef {
  readonly id: string;
  readonly unitId: string;
  readonly number: string | null;
  readonly status: string;
  readonly issueDate: string;
  readonly dueDate: string;
  readonly totalMinor: number;
  readonly amountPaidMinor: number;
  readonly isOverdue: boolean;
}

/** PRP-07: the invoices of units through receivables' published query (ADR-0005), batched by unit ids. */
export interface InvoiceDirectory {
  invoicesOfUnits(tenantId: string, propertyId: string, unitIds: readonly string[]): Promise<UnitInvoicesRef>;
}

/** m5 (PRP-07): the most recent invoices of the units, and the units whose list is longer than the stored limit. */
export interface UnitInvoicesRef {
  readonly invoices: UnitInvoiceRef[];
  readonly unitsWithMore: readonly string[];
}

/** Occupant lookups through the residency published queries (ADR-0005). */
export interface OccupantDirectory {
  unitIdsByOccupantName(tenantId: string, propertyId: string, query: string): Promise<string[]>;
  occupantsOfUnit(tenantId: string, propertyId: string, unitId: string): Promise<OccupantRef[]>;
}

/** Seed for a system draw when staff do not give one (BR-PRK-06). Injected: no Math.random in the app. */
export interface SeedSource {
  next(): number;
}

export interface RegistryDeps {
  readonly uow: RegistryUnitOfWork;
  readonly denials: AccessDenialLog;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly limits: PlanLimitsReader;
  readonly flags: FeatureFlagReader;
  readonly properties: PropertyDirectory;
  readonly modules: ModuleReader;
  readonly seeds: SeedSource;
  readonly occupants: OccupantDirectory;
  /** PRP-07: the unit detail's invoices (optional: a composition without billing shows none). */
  readonly invoices?: InvoiceDirectory;
}

export type R<T> = Promise<Result<T, DomainError>>;
export type { NodeKind };
