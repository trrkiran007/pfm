import type { MemberAudienceRead, MemberAudienceRepository } from '@propsquare/application-residency';
import { and, asc, eq, gt, inArray, isNull, lte, ne, or, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as s from './schema';

/**
 * I7 slice 7 fix pass (COM-04, owner ruling R50 m3, OQ-429): an announcement audience as one keyset read of member ids per page
 * (`id > $after ORDER BY id LIMIT $limit`). Only ids are selected, never a name, contact or other PII column. Archived members
 * never; occupancies of this property active on the property day (start on or before it, end after it). The explicit tenant and
 * property filters repeat the RLS context (defence in depth, ADR-0004); without a property in scope nothing is answered.
 */
export class DrizzleMemberAudienceRepository implements MemberAudienceRepository {
  constructor(
    private readonly db: NodePgDatabase,
    private readonly tenantId: string,
    private readonly propertyId: string | null,
  ) {}

  async memberIds(read: MemberAudienceRead, after: string | null, limit: number): Promise<string[]> {
    const propertyId = this.propertyId;
    if (!propertyId || limit <= 0) return [];
    const live: SQL[] = [
      eq(s.member.tenantId, this.tenantId),
      eq(s.member.propertyId, propertyId),
      ne(s.member.status, 'archived'),
    ];
    if (read.kind === 'property') {
      const rows = await this.db
        .select({ id: s.member.id })
        .from(s.member)
        .where(and(...live, after ? gt(s.member.id, after) : undefined))
        .orderBy(asc(s.member.id))
        .limit(limit);
      return rows.map((r) => r.id);
    }
    if (read.kind === 'units' && read.unitIds.length === 0) return [];
    if (read.kind === 'occupancy_types' && read.occupancyTypes.length === 0) return [];
    const which =
      read.kind === 'units'
        ? inArray(s.occupancy.unitId, [...read.unitIds])
        : inArray(s.occupancy.type, [...read.occupancyTypes]);
    const rows = await this.db
      .selectDistinct({ id: s.occupancy.memberId })
      .from(s.occupancy)
      .innerJoin(s.member, eq(s.member.id, s.occupancy.memberId))
      .where(
        and(
          ...live,
          eq(s.occupancy.tenantId, this.tenantId),
          eq(s.occupancy.propertyId, propertyId),
          which,
          lte(s.occupancy.startDate, read.day),
          or(isNull(s.occupancy.endDate), gt(s.occupancy.endDate, read.day)),
          after ? gt(s.occupancy.memberId, after) : undefined,
        ),
      )
      .orderBy(asc(s.occupancy.memberId))
      .limit(limit);
    return rows.map((r) => r.id);
  }

  async activeIds(ids: readonly string[]): Promise<string[]> {
    const propertyId = this.propertyId;
    if (!propertyId || ids.length === 0) return [];
    const rows = await this.db
      .select({ id: s.member.id })
      .from(s.member)
      .where(
        and(
          eq(s.member.tenantId, this.tenantId),
          eq(s.member.propertyId, propertyId),
          ne(s.member.status, 'archived'),
          inArray(s.member.id, [...new Set(ids)]),
        ),
      )
      .orderBy(asc(s.member.id));
    return rows.map((r) => r.id);
  }
}
