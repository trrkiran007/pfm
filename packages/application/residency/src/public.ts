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

export interface UnitOccupantFact {
  readonly occupancyId: string;
  readonly memberId: string;
  readonly memberName: string;
  readonly type: OccupancyType;
  readonly isPrimary: boolean;
  readonly startDate: string;
  readonly endDate: string | null;
}

export interface ResidencyQueries {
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
