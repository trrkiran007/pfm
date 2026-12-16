import type { AccessDenialLog, AuditRecorder, EventOutbox, Page, PageRequest } from '@propsquare/application-kernel';
import type {
  FamilyInvitation,
  JoinCode,
  JoinRequest,
  Member,
  MemberStatus,
  Occupancy,
} from '@propsquare/domain-residency';
import type { Clock, DomainError, IdGenerator, Result } from '@propsquare/shared-kernel';

/**
 * Caller-owned ports (ADR-0005). Residency never imports another context; the composition root binds
 * these to the published interfaces of tenancy, property-registry and identity.
 */

/**
 * ADR-0014 addendum A: the audit subject of a person known only by a contact, computed the way identity keys
 * invitations (identity's keyed subject). Null when the contact is unusable.
 */
export interface PersonSubjects {
  forContact(contact: { readonly mobile: string | null; readonly email: string | null }): string | null;
}

/** ORG-06 member limit from the tenancy plan (null = unlimited). */
export interface MemberLimitReader {
  memberLimit(tenantId: string): Promise<number | null>;
}

/**
 * Property facts from tenancy: existence, whether the template has units (MEM-04) and the timezone that defines the
 * property's "today" (BR-MNY-06, I4 slice 7 fix 4 D2). Read before any transaction is opened.
 */
export interface PropertyDirectory {
  find(tenantId: string, propertyId: string): Promise<{ readonly hasUnits: boolean; readonly timezone: string } | null>;
  /** The IANA zone of each property, batched in one read; unknown ids are omitted. */
  timezones(tenantId: string, propertyIds: readonly string[]): Promise<ReadonlyMap<string, string>>;
}

/** ORG-04 module state from tenancy; checked after authorisation so attempts stay audited 404s. */
export interface ModuleReader {
  isEnabled(tenantId: string, propertyId: string, module: 'members'): Promise<boolean>;
}

export interface UnitRef {
  readonly id: string;
  readonly code: string;
}

/** Unit validation and display through the property-registry published queries (ADR-0005). */
export interface UnitDirectory {
  /** Unit ids keyed by lower-case code, for the codes that exist in this property. */
  unitIdsByCodes(tenantId: string, propertyId: string, codes: readonly string[]): Promise<Record<string, string>>;
  /** Which of the given unit ids exist in this property. */
  existingUnitIds(tenantId: string, propertyId: string, unitIds: readonly string[]): Promise<string[]>;
  /** Code of each unit id (display only; unknown ids are omitted). */
  unitRefs(tenantId: string, propertyId: string, unitIds: readonly string[]): Promise<UnitRef[]>;
}

/** Tenant feature flags from tenancy (ADR-0010): `mem.family_invites` gates MEM-07. */
export interface FeatureFlagReader {
  isEnabled(tenantId: string, key: 'mem.family_invites'): Promise<boolean>;
}

/** Caller-supplied randomness for join codes (the domain never draws random numbers). */
export interface RandomBytes {
  bytes(n: number): Uint8Array;
}

export interface JoinCodeRepository {
  /** The property's join code in any status, or null when none has been issued. */
  forProperty(): Promise<JoinCode | null>;
  insert(c: JoinCode): Promise<void>;
  /** Optimistic update; false when the version is stale. */
  update(c: JoinCode, expectedVersion: number): Promise<boolean>;
}

export interface JoinRequestFilter {
  readonly status?: JoinRequest['status'];
}

export interface JoinRequestRepository {
  get(id: string): Promise<JoinRequest | null>;
  /** Same as `get`, locking the row until the transaction ends (decisions are serialised). */
  getForUpdate(id: string): Promise<JoinRequest | null>;
  /** The user's pending request in this property, if any (IAM-04: one pending per user per property). */
  pendingForUser(userId: string): Promise<JoinRequest | null>;
  /** Requests the user has made in this property since `since`, any status (rate limit). */
  countSince(userId: string, since: Date): Promise<number>;
  list(filter: JoinRequestFilter, page: PageRequest): Promise<Page<JoinRequest>>;
  insert(r: JoinRequest): Promise<void>;
  /** Optimistic update; false when the version is stale. */
  update(r: JoinRequest, expectedVersion: number): Promise<boolean>;
}

export interface FamilyInvitationFilter {
  readonly status?: FamilyInvitation['status'];
}

export interface FamilyInvitationRepository {
  get(id: string): Promise<FamilyInvitation | null>;
  getForUpdate(id: string): Promise<FamilyInvitation | null>;
  /** Invitations created on the unit since `since`, any status (m5 rate limit). */
  countSinceForUnit(unitId: string, since: Date): Promise<number>;
  list(filter: FamilyInvitationFilter, page: PageRequest): Promise<Page<FamilyInvitation>>;
  insert(f: FamilyInvitation): Promise<void>;
  /** Optimistic update; false when the version is stale. */
  update(f: FamilyInvitation, expectedVersion: number): Promise<boolean>;
}

/** Property-scoped residency settings (`residency.property_setting`). */
export interface PropertySettingRepository {
  getBoolean(key: 'family_invites_require_approval'): Promise<boolean | null>;
  setBoolean(key: 'family_invites_require_approval', value: boolean, updatedByUserId: string): Promise<void>;
}

/** Inbox of the residency consumers (ADR-0006): one row per (consumer, event). */
export interface InboxRepository {
  seen(consumer: string, eventId: string): Promise<boolean>;
  record(consumer: string, eventId: string, tenantId: string): Promise<void>;
}

export interface MemberFilter {
  /** Case-insensitive match on name, mobile, email or member number. */
  readonly q?: string;
  readonly status?: MemberStatus;
}

export interface MemberRepository {
  get(id: string): Promise<Member | null>;
  getMany(ids: readonly string[]): Promise<Member[]>;
  /** I4 slice 5 (R2, OQ-64): every member of the property that is billable, i.e. not archived (one query). */
  billable(): Promise<Member[]>;
  /** Members of the tenant linked to a user (consumer own profile, BR-ACC-02). */
  /** The user's members in the tenant, oldest first by created_at, id (callers rely on this order, m12). */
  byUserInTenant(userId: string): Promise<Member[]>;
  /** R27 (OQ-374): the members of these users in one property (any status), oldest first by created_at, id, in one read. */
  byUsersInProperty(userIds: readonly string[], propertyId: string): Promise<Member[]>;
  /** The member created from a consumer invitation, if any. */
  byInvitation(invitationId: string): Promise<Member | null>;
  list(filter: MemberFilter, page: PageRequest): Promise<Page<Member>>;
  /** Mobiles, emails and member numbers of every member of the property (MEM-01, MEM-05 duplicates). */
  contactIndex(): Promise<{ readonly mobiles: string[]; readonly emails: string[]; readonly memberNos: string[] }>;
  /** Members of the tenant, all properties (ORG-06). */
  countForTenant(): Promise<number>;
  /** R15 / OQ-360: the tenant's members that are not archived, ascending by id after `afterId` (keyset), at most `limit`. */
  pageForTenant(afterId: string | null, limit: number): Promise<Member[]>;
  /** Plan-limit serialisation: transaction-scoped advisory lock per tenant. */
  lockTenantForLimits(): Promise<void>;
  /** Next free member number of the property (MEM-04); called under the property's lock. */
  nextMemberNo(): Promise<string>;
  /** Serialises member-number allocation for the property. */
  lockPropertyForNumbers(): Promise<void>;
  insert(m: Member): Promise<void>;
  /** Optimistic update; false when the version is stale. */
  update(m: Member, expectedVersion: number): Promise<boolean>;
  /** M6: links the member to the invitation it was created for, only when no invitation is linked yet. */
  setInvitation(memberId: string, invitationId: string): Promise<boolean>;
}

export interface OccupancyWithMember {
  readonly occupancy: Occupancy;
  readonly memberName: string;
}

export interface OccupancyRepository {
  get(id: string): Promise<Occupancy | null>;
  /** Every occupancy of the unit, current and past, earliest first. */
  forUnit(unitId: string): Promise<Occupancy[]>;
  /** Occupancies of several units (listing and primary lookups). */
  forUnits(unitIds: readonly string[]): Promise<Occupancy[]>;
  /** I4 slice 9 (BIL-14): the occupancies overlapping two property-local dates (both inclusive), one query. */
  overlapping(from: string, to: string): Promise<Occupancy[]>;
  /** Active occupancies on a date for a member set, with the member's name. */
  activeForMembers(memberIds: readonly string[], asOf: string): Promise<OccupancyWithMember[]>;
  /** Unit ids where an active occupant's name matches the query (PRP-06). */
  unitIdsByOccupantName(query: string, asOf: string): Promise<string[]>;
  /** Occupancies with the names of their members (PRP-07 unit detail). */
  listWithNamesForUnit(unitId: string): Promise<OccupancyWithMember[]>;
  insert(o: Occupancy): Promise<void>;
  /** Optimistic update; false when the version is stale. */
  update(o: Occupancy, expectedVersion: number): Promise<boolean>;
  /** Serialises primary-contact changes and occupancy writes for one unit (MEM-03). */
  lockUnit(unitId: string): Promise<void>;
  /** Occupancies of a member (history and current). */
  ofMember(memberId: string): Promise<Occupancy[]>;
}

/** Everything one residency transaction can touch (its own schema only). */
/**
 * I7 slice 7 fix (R50 m3, OQ-429): one keyset page of an announcement audience, as ids. `day` is the property day an occupancy
 * must be active on (start on or before it, end after it). Archived members never; another property's rows never.
 */
export type MemberAudienceRead =
  | { readonly kind: 'property' }
  | { readonly kind: 'units'; readonly unitIds: readonly string[]; readonly day: string }
  | { readonly kind: 'occupancy_types'; readonly occupancyTypes: readonly string[]; readonly day: string };

/** R50 m3 (OQ-429): the audience reads in SQL, ids only (no name, contact or other PII column is read). */
export interface MemberAudienceRepository {
  /** At most `limit` distinct member ids greater than `after`, ascending (`id > $after ORDER BY id LIMIT $limit`). */
  memberIds(read: MemberAudienceRead, after: string | null, limit: number): Promise<string[]>;
  /** Of these ids, the property's members that are not archived, ascending. */
  activeIds(ids: readonly string[]): Promise<string[]>;
}

export interface ResidencyTx {
  readonly members: MemberRepository;
  readonly audience: MemberAudienceRepository;
  readonly occupancies: OccupancyRepository;
  readonly joinCodes: JoinCodeRepository;
  readonly joinRequests: JoinRequestRepository;
  readonly familyInvitations: FamilyInvitationRepository;
  readonly settings: PropertySettingRepository;
  readonly inbox: InboxRepository;
  readonly audit: AuditRecorder;
  readonly outbox: EventOutbox;
}

/** Tenant and property a submitted join code belongs to (resolved before any tenant context exists). */
export interface JoinCodeTarget {
  readonly tenantId: string;
  readonly propertyId: string;
  readonly joinCodeId: string;
}

/**
 * Transaction scope. `propertyId` is the property every repository query filters by; row-level
 * security is property-scoped unless the work is `tenantWide` (plan-limit counts, consumer views).
 */
export interface ResidencyScope {
  readonly tenantId: string;
  readonly propertyId: string | null;
  readonly userId?: string | null;
  readonly tenantWide?: boolean;
}

export interface ResidencyUnitOfWork {
  run<T>(scope: ResidencyScope, fn: (tx: ResidencyTx) => Promise<T>): Promise<T>;
  /** IAM-04: code → tenant and property, through the narrow lookup only; null for unknown codes. */
  resolveJoinCode(code: string, userId: string): Promise<JoinCodeTarget | null>;
}

/** Fixed-window counter for join misses (m4), Redis-backed in production like the other rate limits (NFR-07). */
export interface JoinMissCounter {
  hit(key: string, limit: number, windowSeconds: number): Promise<{ allowed: boolean }>;
}

/** Configurable residency limits (stored settings with these defaults, set by the composition root from env). */
export interface ResidencyPolicy {
  /** m4: unanswered join codes per user per hour before 429. */
  readonly joinMissesPerHour: number;
  /** m5: family invitations per unit per 24 hours before 429. */
  readonly familyInvitesPerUnitPerDay: number;
}

export interface ResidencyDeps {
  readonly uow: ResidencyUnitOfWork;
  readonly joinMisses: JoinMissCounter;
  readonly policy: ResidencyPolicy;
  readonly denials: AccessDenialLog;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly limits: MemberLimitReader;
  readonly properties: PropertyDirectory;
  readonly modules: ModuleReader;
  readonly units: UnitDirectory;
  readonly subjects: PersonSubjects;
  readonly flags: FeatureFlagReader;
  readonly random: RandomBytes;
}

export type R<T> = Promise<Result<T, DomainError>>;
