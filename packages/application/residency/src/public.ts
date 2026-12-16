/**
 * Published interface of the residency context (ADR-0005). Other contexts (property-registry for unit
 * detail and filters, billing in I4, communications in I7) depend on THIS file only. Queries are
 * read-only, run in their own transaction and may be stale.
 */
import type { Member, OccupancyType } from '@propsquare/domain-residency';
import type { DomainError, Result } from '@propsquare/shared-kernel';

export interface PrimaryOccupantFact {
  readonly unitId: string;
  readonly memberId: string;
}

export interface MemberFact {
  readonly id: string;
  readonly name: string;
  readonly mobile: string | null;
  readonly email: string | null;
  readonly memberNo: string | null;
  readonly status: Member['status'];
}

export interface BookingEligibilityFact {
  readonly memberId: string;
  readonly memberStatus: Member['status'];
  /** The occupancy of the named unit active on the date, or null (no unit named, or no active occupancy there). */
  readonly occupancy: { readonly type: OccupancyType; readonly isPrimary: boolean } | null;
}

export interface UnitOccupantFact {
  readonly occupancyId: string;
  readonly memberId: string;
  readonly memberName: string;
  readonly type: OccupancyType;
  readonly isPrimary: boolean;
  readonly startDate: string;
  readonly endDate: string | null;
}

/** I4 slice 9 (BIL-14): an occupancy overlapping a window (its unit, member, primary flag, start and end; end null while open). */
export interface MoveInOccupancyFact {
  readonly unitId: string;
  readonly memberId: string;
  readonly isPrimary: boolean;
  readonly startDate: string;
  readonly endDate: string | null;
}

/** R15 / OQ-360: a member as the Communications preference backfill needs it. */
export interface PreferenceBackfillMemberFact {
  readonly memberId: string;
  readonly propertyId: string;
  readonly notificationPrefs: { readonly email: boolean; readonly sms: boolean; readonly push: boolean };
  readonly version: number;
}

export interface ResidencyQueries {
  /**
   * I4 slice 9 (BIL-14, additive): the occupancies of the property overlapping `from` to `to` (property-local dates, both
   * inclusive: start on or before `to`, end open or after `from`), in one read. Read-only and may be stale.
   */
  getOccupanciesOverlapping(
    tenantId: string,
    propertyId: string,
    from: string,
    to: string,
  ): Promise<MoveInOccupancyFact[]>;
  /** Primary member per unit active on `asOf` (billing parties in I4). */
  getPrimaryOccupants(
    tenantId: string,
    propertyId: string,
    unitIds: readonly string[],
    asOf: Date,
  ): Promise<PrimaryOccupantFact[]>;
  /** Display data for billing parties and lists. Unknown or foreign ids are omitted. */
  getMembers(tenantId: string, propertyId: string, memberIds: readonly string[]): Promise<MemberFact[]>;
  /**
   * I4 slice 5 (R2, OQ-64, additive): every billable member of the property (invited, active and suspended; never archived),
   * read in one query. Empty when the property holds none. Read-only and may be stale.
   */
  getBillableMembers(tenantId: string, propertyId: string): Promise<MemberFact[]>;
  /**
   * BR-ACC-02 / M7: unit ids where the user's member holds an active occupancy on `asOf`, limited to
   * `propertyIds`: the properties where the user holds a grant that carries member:read (caller-supplied, since
   * grants belong to identity). Empty means none.
   */
  activeUnitIdsForUser(tenantId: string, userId: string, asOf: Date, propertyIds: readonly string[]): Promise<string[]>;
  /** PRP-06 occupant-name filter: unit ids with an active occupant whose name matches `query`. */
  unitIdsByOccupantName(tenantId: string, propertyId: string, query: string): Promise<string[]>;
  /** PRP-07 unit detail: current and past occupants of the unit, newest first. */
  occupantsOfUnit(tenantId: string, propertyId: string, unitId: string): Promise<UnitOccupantFact[]>;
  /** ORG-06 usage: members of all properties of the tenant. */
  countMembers(tenantId: string): Promise<number>;
  /**
   * M6 (IAM-04, MEM-05, MEM-07): the contact a member can be invited on, read under the tenant and property. Null
   * when the member is not visible there, is archived, or has no contact.
   */
  invitationTargetOfMember(input: {
    tenantId: string;
    propertyId: string;
    memberId: string;
  }): Promise<{ mobile: string | null; email: string | null } | null>;
  /**
   * I3 bookings (AMN-05, BKG-06): the booker's member state and, when a unit is named, the member's active occupancy
   * of that unit on `onDate` (a property-local YYYY-MM-DD). Null when the member is not in this property. Read-only.
   */
  bookingEligibility(input: {
    tenantId: string;
    propertyId: string;
    memberId: string;
    unitId: string | null;
    onDate: string;
  }): Promise<BookingEligibilityFact | null>;
  /**
   * I3 bookings (BKG-06, OQ-13): the member of the user in this property, unless archived. Null when there is none.
   * Callers pass a property where the user already holds the permission (M7).
   */
  memberIdForUser(input: { tenantId: string; propertyId: string; userId: string }): Promise<string | null>;
  /**
   * I7 slice 4 (R27 / OQ-374, additive): the member of each user in this property, in one read, with the choice of
   * memberIdForUser (not archived; an active member first, then the oldest). Users without one are absent. Read-only, may be stale.
   */
  memberIdsForUsers(input: {
    tenantId: string;
    propertyId: string;
    userIds: readonly string[];
  }): Promise<ReadonlyMap<string, string>>;
  /**
   * I7 slice 2 fix (R15, OQ-360, additive): one page of the tenant's members that are not archived, ascending by id (keyset:
   * `after` is the last id of the previous page), with the property, the I2 notification flags and the member version, for the
   * Communications preference backfill. Ids and flags only. `limit` is clamped to 1..500. Read-only and may be stale.
   */
  membersForPreferenceBackfill(input: {
    tenantId: string;
    after: string | null;
    limit: number;
  }): Promise<{ readonly items: readonly PreferenceBackfillMemberFact[]; readonly next: string | null }>;
  /**
   * I4 slice 7 part 4 (BR-ACC-02, OQ-78, additive): the consumer's facts in one property in one read: the member the
   * user is there (the same choice as memberIdForUser) and the units where that property's members hold an active
   * occupancy on `asOf` (a former occupancy is not one). Batched: one call answers a whole /me request.
   */
  consumerFactsForUser(input: {
    tenantId: string;
    propertyId: string;
    userId: string;
    asOf: Date;
  }): Promise<{ readonly memberId: string | null; readonly activeUnitIds: readonly string[] }>;
}

/**
 * I7 slice 7 (COM-04, additive): who an announcement reaches in a property. `units` names the units of a structure node's subtree
 * or of unit types (Communications reads them from property-registry); `occupancy_types` the occupancy types (MEM-02).
 */
export type ResidencyAudienceFilter =
  | { readonly kind: 'property' }
  | { readonly kind: 'units'; readonly unitIds: readonly string[] }
  | {
      readonly kind: 'occupancy_types';
      readonly occupancyTypes: readonly ('owner' | 'tenant_occupant' | 'family' | 'lessee')[];
    };

/**
 * I7 slice 7 (COM-04, additive, a separate interface so the fakes of `ResidencyQueries` stay as they are): the member ids of an
 * announcement audience. Ids only (never a name or contact), ascending, keyset-paged; archived members never; occupancies active
 * on the property's day of `asOf`. Read-only and may be stale.
 */
export interface ResidencyAudienceQueries {
  audienceMemberIds(input: {
    tenantId: string;
    propertyId: string;
    asOf: Date;
    filter: ResidencyAudienceFilter;
    after: string | null;
    limit: number;
  }): Promise<{ readonly items: readonly string[]; readonly next: string | null }>;
  /** Of these ids, the members of this property that are not archived, ascending (another property's member is absent). */
  activeMemberIds(input: { tenantId: string; propertyId: string; memberIds: readonly string[] }): Promise<string[]>;
}

/** Published commands (ADR-0005): idempotent, own transaction, failure reported to the caller. */
export interface ResidencyCommands {
  /**
   * IAM-04 link: called after a consumer invitation is accepted. Links the member created from the
   * invitation to the new user and activates it. A non-member invitation returns null.
   */
  linkInvitedMember(input: {
    tenantId: string;
    invitationId: string;
    userId: string;
    requestId: string;
  }): Promise<Result<{ memberId: string } | null, DomainError>>;
}
