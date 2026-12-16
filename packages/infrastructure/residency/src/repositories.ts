import { checkedCursor, type CursorKind } from '@propsquare/platform';
import type { Page, PageRequest } from '@propsquare/application-kernel';
import type {
  FamilyInvitationFilter,
  FamilyInvitationRepository,
  InboxRepository,
  JoinCodeRepository,
  JoinRequestFilter,
  JoinRequestRepository,
  MemberFilter,
  MemberRepository,
  OccupancyRepository,
  OccupancyWithMember,
  PropertySettingRepository,
} from '@propsquare/application-residency';
import type { FamilyInvitation, JoinCode, JoinRequest, Member, Occupancy } from '@propsquare/domain-residency';
import { and, asc, desc, eq, gt, gte, inArray, isNull, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as s from './schema';

type Db = NodePgDatabase;

const encodeCursor = (parts: string[]) => Buffer.from(parts.join('\u0000')).toString('base64url');
const decodeCursor = (c: string | undefined, kinds: readonly CursorKind[]): string[] | null => {
  if (!c) return null;
  return checkedCursor(Buffer.from(c, 'base64url').toString('utf8').split('\u0000'), kinds);
};
const clampLimit = (n: number) => Math.min(Math.max(Math.trunc(n) || 50, 1), 200);
/** Case-insensitive substring match; the needle is a bound parameter, never interpolated. */
const contains = (col: unknown, needle: string) => sql`strpos(lower(${col}), lower(${needle})) > 0`;

const toMember = (r: typeof s.member.$inferSelect): Member => ({
  id: r.id,
  tenantId: r.tenantId,
  propertyId: r.propertyId,
  name: r.name,
  mobile: r.mobile,
  email: r.email,
  preferredLanguage: r.preferredLanguage,
  notificationPrefs: { email: r.notificationPrefs.email, sms: r.notificationPrefs.sms, push: r.notificationPrefs.push },
  memberNo: r.memberNo,
  status: r.status as Member['status'],
  userId: r.userId,
  version: r.version,
});

const toOccupancy = (r: typeof s.occupancy.$inferSelect): Occupancy => ({
  id: r.id,
  tenantId: r.tenantId,
  propertyId: r.propertyId,
  unitId: r.unitId,
  memberId: r.memberId,
  type: r.type as Occupancy['type'],
  startDate: r.startDate,
  endDate: r.endDate,
  isPrimary: r.isPrimary,
  version: r.version,
});

/**
 * Member repository bound to one residency transaction. `propertyId` null means tenant-wide work
 * (RLS still applies to the tenant); property-scoped queries add the property filter explicitly.
 */
export class DrizzleMemberRepository implements MemberRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly propertyId: string | null,
    private readonly actorUserId: string | null,
  ) {}

  private scope(): SQL | undefined {
    return this.propertyId ? eq(s.member.propertyId, this.propertyId) : undefined;
  }

  async get(id: string): Promise<Member | null> {
    const [r] = await this.db
      .select()
      .from(s.member)
      .where(and(eq(s.member.id, id), this.scope()));
    return r ? toMember(r) : null;
  }

  async getMany(ids: readonly string[]): Promise<Member[]> {
    if (ids.length === 0) return [];
    const rows = await this.db
      .select()
      .from(s.member)
      .where(and(inArray(s.member.id, [...ids]), this.scope()));
    return rows.map(toMember);
  }

  /** I4 slice 5 (R2, OQ-64): the members of the property that are not archived, oldest first (one query). */
  async billable(): Promise<Member[]> {
    const rows = await this.db
      .select()
      .from(s.member)
      .where(and(ne(s.member.status, 'archived'), this.scope()))
      .orderBy(asc(s.member.createdAt), asc(s.member.id));
    return rows.map(toMember);
  }

  async byUserInTenant(userId: string): Promise<Member[]> {
    const rows = await this.db
      .select()
      .from(s.member)
      .where(and(eq(s.member.userId, userId), eq(s.member.tenantId, this.tenantId)))
      .orderBy(asc(s.member.createdAt), asc(s.member.id));
    return rows.map(toMember);
  }

  async byUsersInProperty(userIds: readonly string[], propertyId: string): Promise<Member[]> {
    if (userIds.length === 0) return [];
    const rows = await this.db
      .select()
      .from(s.member)
      .where(
        and(
          inArray(s.member.userId, [...userIds]),
          eq(s.member.propertyId, propertyId),
          eq(s.member.tenantId, this.tenantId),
        ),
      )
      .orderBy(asc(s.member.createdAt), asc(s.member.id));
    return rows.map(toMember);
  }

  async byInvitation(invitationId: string): Promise<Member | null> {
    const [r] = await this.db.select().from(s.member).where(eq(s.member.invitationId, invitationId));
    return r ? toMember(r) : null;
  }

  async list(filter: MemberFilter, page: PageRequest): Promise<Page<Member>> {
    const limit = clampLimit(page.limit);
    const c = decodeCursor(page.cursor, ['text', 'uuid']);
    const conds: SQL[] = [];
    const scope = this.scope();
    if (scope) conds.push(scope);
    if (filter.status) conds.push(eq(s.member.status, filter.status));
    const q = filter.q?.trim();
    if (q) {
      conds.push(
        or(
          contains(s.member.name, q),
          contains(s.member.mobile, q),
          contains(s.member.email, q),
          contains(s.member.memberNo, q),
        ) as SQL,
      );
    }
    if (c) {
      const [ln, id] = c as [string, string];
      conds.push(
        or(sql`lower(${s.member.name}) > ${ln}`, and(sql`lower(${s.member.name}) = ${ln}`, gt(s.member.id, id))) as SQL,
      );
    }
    const rows = await this.db
      .select()
      .from(s.member)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(asc(sql`lower(${s.member.name})`), asc(s.member.id))
      .limit(limit + 1);
    const items = rows.slice(0, limit).map(toMember);
    const last = rows[Math.min(rows.length, limit) - 1];
    return {
      items,
      nextCursor: rows.length > limit && last ? encodeCursor([last.name.toLowerCase(), last.id]) : null,
    };
  }

  async contactIndex(): Promise<{ mobiles: string[]; emails: string[]; memberNos: string[] }> {
    const rows = await this.db
      .select({ mobile: s.member.mobile, email: s.member.email, memberNo: s.member.memberNo })
      .from(s.member)
      .where(this.scope());
    return {
      mobiles: rows.flatMap((r) => (r.mobile ? [r.mobile] : [])),
      emails: rows.flatMap((r) => (r.email ? [r.email.toLowerCase()] : [])),
      memberNos: rows.flatMap((r) => (r.memberNo ? [r.memberNo] : [])),
    };
  }

  /**
   * ORG-06: members of the whole tenant. The explicit tenant predicate is required: under a property-scoped RLS
   * context the database would otherwise count one property only (M3). Callers run it tenant-wide.
   */
  async countForTenant(): Promise<number> {
    const [r] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(s.member)
      .where(eq(s.member.tenantId, this.tenantId));
    return r?.n ?? 0;
  }

  /**
   * R15 / OQ-360: one keyset page of the tenant's members that are not archived, ascending by id. The explicit tenant predicate
   * matters as for countForTenant: callers run it tenant-wide.
   */
  async pageForTenant(afterId: string | null, limit: number): Promise<Member[]> {
    const rows = await this.db
      .select()
      .from(s.member)
      .where(
        and(
          eq(s.member.tenantId, this.tenantId),
          ne(s.member.status, 'archived'),
          afterId === null ? undefined : gt(s.member.id, afterId),
        ),
      )
      .orderBy(asc(s.member.id))
      .limit(limit);
    return rows.map(toMember);
  }

  /** Plan-limit serialisation (ORG-06): one advisory lock per tenant, held until the transaction ends. */
  async lockTenantForLimits(): Promise<void> {
    await this.db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`members:${this.tenantId}`}, 0))`);
  }

  async lockPropertyForNumbers(): Promise<void> {
    await this.db.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`member-no:${this.propertyId ?? ''}`}, 0))`,
    );
  }

  /** MEM-04: generated member numbers are M + six digits; the next one follows the highest in the property. */
  async nextMemberNo(): Promise<string> {
    const res = await this.db.execute(
      sql`select coalesce(max(substring(member_no from 2)::int), 0) + 1 as next
          from residency.member
          where property_id = ${this.propertyId} and member_no ~ '^M[0-9]{6}$'`,
    );
    const next = Number((res.rows[0] as { next: number | string } | undefined)?.next ?? 1);
    return `M${String(next).padStart(6, '0')}`;
  }

  async insert(m: Member): Promise<void> {
    await this.db.insert(s.member).values({
      id: m.id,
      tenantId: m.tenantId,
      propertyId: m.propertyId,
      name: m.name,
      mobile: m.mobile,
      email: m.email,
      preferredLanguage: m.preferredLanguage,
      notificationPrefs: { ...m.notificationPrefs },
      memberNo: m.memberNo,
      status: m.status,
      userId: m.userId,
      version: m.version,
      createdBy: this.actorUserId,
      updatedBy: this.actorUserId,
    });
  }

  async update(m: Member, expectedVersion: number): Promise<boolean> {
    const rows = await this.db
      .update(s.member)
      .set({
        name: m.name,
        mobile: m.mobile,
        email: m.email,
        preferredLanguage: m.preferredLanguage,
        notificationPrefs: { ...m.notificationPrefs },
        status: m.status,
        userId: m.userId,
        version: m.version,
        updatedAt: new Date(),
        updatedBy: this.actorUserId,
      })
      .where(and(eq(s.member.id, m.id), eq(s.member.version, expectedVersion), this.scope()))
      .returning({ id: s.member.id });
    return rows.length === 1;
  }

  async setInvitation(memberId: string, invitationId: string): Promise<boolean> {
    const res = await this.db
      .update(s.member)
      .set({ invitationId, updatedAt: new Date() })
      .where(and(eq(s.member.id, memberId), isNull(s.member.invitationId)))
      .returning({ id: s.member.id });
    return res.length === 1;
  }
}

/** Occupancy repository (MEM-02, MEM-03, MEM-06); the database exclusion constraint is the last guard. */
export class DrizzleOccupancyRepository implements OccupancyRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly propertyId: string | null,
    private readonly actorUserId: string | null,
  ) {}

  private scope(): SQL | undefined {
    return this.propertyId ? eq(s.occupancy.propertyId, this.propertyId) : undefined;
  }

  async get(id: string): Promise<Occupancy | null> {
    const [r] = await this.db
      .select()
      .from(s.occupancy)
      .where(and(eq(s.occupancy.id, id), this.scope()));
    return r ? toOccupancy(r) : null;
  }

  async forUnit(unitId: string): Promise<Occupancy[]> {
    const rows = await this.db
      .select()
      .from(s.occupancy)
      .where(and(eq(s.occupancy.unitId, unitId), this.scope()))
      .orderBy(asc(s.occupancy.startDate), asc(s.occupancy.id));
    return rows.map(toOccupancy);
  }

  /**
   * I4 slice 9 (BIL-14): the occupancies overlapping [from, to] (start on or before `to`; end open or after `from`), in one
   * query. The scope is this tenant and property.
   */
  async overlapping(from: string, to: string): Promise<Occupancy[]> {
    const rows = await this.db
      .select()
      .from(s.occupancy)
      .where(
        and(
          lte(s.occupancy.startDate, to),
          or(isNull(s.occupancy.endDate), gt(s.occupancy.endDate, from)),
          this.scope(),
        ),
      )
      .orderBy(asc(s.occupancy.startDate), asc(s.occupancy.id));
    return rows.map(toOccupancy);
  }

  async forUnits(unitIds: readonly string[]): Promise<Occupancy[]> {
    if (unitIds.length === 0) return [];
    const rows = await this.db
      .select()
      .from(s.occupancy)
      .where(and(inArray(s.occupancy.unitId, [...unitIds]), this.scope()))
      .orderBy(asc(s.occupancy.startDate), asc(s.occupancy.id));
    return rows.map(toOccupancy);
  }

  async activeForMembers(memberIds: readonly string[], asOf: string): Promise<OccupancyWithMember[]> {
    if (memberIds.length === 0) return [];
    const rows = await this.db
      .select({ occ: s.occupancy, name: s.member.name })
      .from(s.occupancy)
      .innerJoin(s.member, eq(s.member.id, s.occupancy.memberId))
      .where(
        and(
          inArray(s.occupancy.memberId, [...memberIds]),
          sql`${s.occupancy.startDate} <= ${asOf}`,
          or(isNull(s.occupancy.endDate), gt(s.occupancy.endDate, asOf)),
          sql`${s.member.status} <> 'archived'`,
          this.scope(),
        ),
      )
      .orderBy(asc(s.occupancy.startDate), asc(s.occupancy.id));
    return rows.map((r) => ({ occupancy: toOccupancy(r.occ), memberName: r.name }));
  }

  async unitIdsByOccupantName(query: string, asOf: string): Promise<string[]> {
    const rows = await this.db
      .selectDistinct({ unitId: s.occupancy.unitId })
      .from(s.occupancy)
      .innerJoin(s.member, eq(s.member.id, s.occupancy.memberId))
      .where(
        and(
          contains(s.member.name, query),
          sql`${s.occupancy.startDate} <= ${asOf}`,
          or(isNull(s.occupancy.endDate), gt(s.occupancy.endDate, asOf)),
          sql`${s.member.status} <> 'archived'`,
          this.scope(),
        ),
      );
    return rows.map((r) => r.unitId);
  }

  async listWithNamesForUnit(unitId: string): Promise<OccupancyWithMember[]> {
    const rows = await this.db
      .select({ occ: s.occupancy, name: s.member.name })
      .from(s.occupancy)
      .innerJoin(s.member, eq(s.member.id, s.occupancy.memberId))
      .where(and(eq(s.occupancy.unitId, unitId), this.scope()))
      .orderBy(desc(s.occupancy.startDate), asc(s.occupancy.id));
    return rows.map((r) => ({ occupancy: toOccupancy(r.occ), memberName: r.name }));
  }

  async insert(o: Occupancy): Promise<void> {
    await this.db.insert(s.occupancy).values({
      id: o.id,
      tenantId: o.tenantId,
      propertyId: o.propertyId,
      unitId: o.unitId,
      memberId: o.memberId,
      type: o.type,
      startDate: o.startDate,
      endDate: o.endDate,
      isPrimary: o.isPrimary,
      version: o.version,
      createdBy: this.actorUserId,
      updatedBy: this.actorUserId,
    });
  }

  async update(o: Occupancy, expectedVersion: number): Promise<boolean> {
    const rows = await this.db
      .update(s.occupancy)
      .set({
        endDate: o.endDate,
        isPrimary: o.isPrimary,
        memberId: o.memberId,
        version: o.version,
        updatedAt: new Date(),
        updatedBy: this.actorUserId,
      })
      .where(and(eq(s.occupancy.id, o.id), eq(s.occupancy.version, expectedVersion), this.scope()))
      .returning({ id: s.occupancy.id });
    return rows.length === 1;
  }

  async lockUnit(unitId: string): Promise<void> {
    await this.db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`occupancy:${unitId}`}, 0))`);
  }

  async ofMember(memberId: string): Promise<Occupancy[]> {
    const rows = await this.db
      .select()
      .from(s.occupancy)
      .where(and(eq(s.occupancy.memberId, memberId), this.scope()))
      .orderBy(asc(s.occupancy.startDate));
    return rows.map(toOccupancy);
  }
}

const toJoinCode = (r: typeof s.joinCode.$inferSelect): JoinCode => ({
  id: r.id,
  tenantId: r.tenantId,
  propertyId: r.propertyId,
  code: r.code,
  status: r.status as JoinCode['status'],
  version: r.version,
});

const toJoinRequest = (r: typeof s.joinRequest.$inferSelect): JoinRequest => ({
  id: r.id,
  tenantId: r.tenantId,
  propertyId: r.propertyId,
  userId: r.userId,
  joinCodeId: r.joinCodeId,
  unitCode: r.unitCode,
  name: r.name,
  mobile: r.mobile,
  email: r.email,
  status: r.status as JoinRequest['status'],
  rejectionReason: r.rejectionReason,
  version: r.version,
});

const toFamilyInvitation = (r: typeof s.familyInvitation.$inferSelect): FamilyInvitation => ({
  id: r.id,
  tenantId: r.tenantId,
  propertyId: r.propertyId,
  unitId: r.unitId,
  invitedByMemberId: r.invitedByMemberId,
  inviteeName: r.inviteeName,
  inviteeMobile: r.inviteeMobile,
  inviteeEmail: r.inviteeEmail,
  status: r.status as FamilyInvitation['status'],
  version: r.version,
});

/** Join code of the property (IAM-04): one row per property; the lookup row follows it by trigger (0011). */
export class DrizzleJoinCodeRepository implements JoinCodeRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly propertyId: string | null,
  ) {}

  private scope(): SQL | undefined {
    return this.propertyId ? eq(s.joinCode.propertyId, this.propertyId) : undefined;
  }

  async forProperty(): Promise<JoinCode | null> {
    const [r] = await this.db.select().from(s.joinCode).where(this.scope()).limit(1);
    return r ? toJoinCode(r) : null;
  }

  async insert(c: JoinCode): Promise<void> {
    await this.db.insert(s.joinCode).values({
      id: c.id,
      tenantId: this.tenantId,
      propertyId: c.propertyId,
      code: c.code,
      status: c.status,
      version: c.version,
    });
  }

  async update(c: JoinCode, expectedVersion: number): Promise<boolean> {
    const rows = await this.db
      .update(s.joinCode)
      .set({ code: c.code, status: c.status, version: c.version, updatedAt: new Date() })
      .where(and(eq(s.joinCode.id, c.id), eq(s.joinCode.version, expectedVersion), this.scope()))
      .returning({ id: s.joinCode.id });
    return rows.length === 1;
  }
}

/** Join requests (IAM-04): decisions lock the row; pagination is by id, which is time-ordered (UUID v7). */
export class DrizzleJoinRequestRepository implements JoinRequestRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly propertyId: string | null,
    private readonly actorUserId: string | null,
  ) {}

  private scope(): SQL | undefined {
    return this.propertyId ? eq(s.joinRequest.propertyId, this.propertyId) : undefined;
  }

  async get(id: string): Promise<JoinRequest | null> {
    const [r] = await this.db
      .select()
      .from(s.joinRequest)
      .where(and(eq(s.joinRequest.id, id), this.scope()));
    return r ? toJoinRequest(r) : null;
  }

  async getForUpdate(id: string): Promise<JoinRequest | null> {
    const [r] = await this.db
      .select()
      .from(s.joinRequest)
      .where(and(eq(s.joinRequest.id, id), this.scope()))
      .for('update');
    return r ? toJoinRequest(r) : null;
  }

  async pendingForUser(userId: string): Promise<JoinRequest | null> {
    const [r] = await this.db
      .select()
      .from(s.joinRequest)
      .where(and(eq(s.joinRequest.userId, userId), eq(s.joinRequest.status, 'pending'), this.scope()))
      .limit(1);
    return r ? toJoinRequest(r) : null;
  }

  async countSince(userId: string, since: Date): Promise<number> {
    const [r] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(s.joinRequest)
      .where(and(eq(s.joinRequest.userId, userId), gt(s.joinRequest.createdAt, since), this.scope()));
    return r?.n ?? 0;
  }

  async list(filter: JoinRequestFilter, page: PageRequest): Promise<Page<JoinRequest>> {
    const limit = clampLimit(page.limit);
    const c = decodeCursor(page.cursor, ['uuid']);
    const conds: SQL[] = [];
    const scope = this.scope();
    if (scope) conds.push(scope);
    if (filter.status) conds.push(eq(s.joinRequest.status, filter.status));
    if (c) conds.push(gt(s.joinRequest.id, c[0] as string));
    const rows = await this.db
      .select()
      .from(s.joinRequest)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(asc(s.joinRequest.id))
      .limit(limit + 1);
    const items = rows.slice(0, limit).map(toJoinRequest);
    const last = rows[Math.min(rows.length, limit) - 1];
    return { items, nextCursor: rows.length > limit && last ? encodeCursor([last.id]) : null };
  }

  async insert(r: JoinRequest): Promise<void> {
    await this.db.insert(s.joinRequest).values({
      id: r.id,
      tenantId: this.tenantId,
      propertyId: r.propertyId,
      userId: r.userId,
      joinCodeId: r.joinCodeId,
      unitCode: r.unitCode,
      name: r.name,
      mobile: r.mobile,
      email: r.email,
      status: r.status,
      rejectionReason: r.rejectionReason,
      version: r.version,
    });
  }

  async update(r: JoinRequest, expectedVersion: number): Promise<boolean> {
    const rows = await this.db
      .update(s.joinRequest)
      .set({
        status: r.status,
        rejectionReason: r.rejectionReason,
        decidedBy: this.actorUserId,
        version: r.version,
        updatedAt: new Date(),
      })
      .where(and(eq(s.joinRequest.id, r.id), eq(s.joinRequest.version, expectedVersion), this.scope()))
      .returning({ id: s.joinRequest.id });
    return rows.length === 1;
  }
}

/** Family invitations (MEM-07). */
export class DrizzleFamilyInvitationRepository implements FamilyInvitationRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly propertyId: string | null,
    private readonly actorUserId: string | null,
  ) {}

  private scope(): SQL | undefined {
    return this.propertyId ? eq(s.familyInvitation.propertyId, this.propertyId) : undefined;
  }

  /** m5: invitations on the unit created since the given instant, whatever their status. */
  async countSinceForUnit(unitId: string, since: Date): Promise<number> {
    const [r] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(s.familyInvitation)
      .where(and(eq(s.familyInvitation.unitId, unitId), gte(s.familyInvitation.createdAt, since)));
    return r?.n ?? 0;
  }

  async get(id: string): Promise<FamilyInvitation | null> {
    const [r] = await this.db
      .select()
      .from(s.familyInvitation)
      .where(and(eq(s.familyInvitation.id, id), this.scope()));
    return r ? toFamilyInvitation(r) : null;
  }

  async getForUpdate(id: string): Promise<FamilyInvitation | null> {
    const [r] = await this.db
      .select()
      .from(s.familyInvitation)
      .where(and(eq(s.familyInvitation.id, id), this.scope()))
      .for('update');
    return r ? toFamilyInvitation(r) : null;
  }

  async list(filter: FamilyInvitationFilter, page: PageRequest): Promise<Page<FamilyInvitation>> {
    const limit = clampLimit(page.limit);
    const c = decodeCursor(page.cursor, ['uuid']);
    const conds: SQL[] = [];
    const scope = this.scope();
    if (scope) conds.push(scope);
    if (filter.status) conds.push(eq(s.familyInvitation.status, filter.status));
    if (c) conds.push(gt(s.familyInvitation.id, c[0] as string));
    const rows = await this.db
      .select()
      .from(s.familyInvitation)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(asc(s.familyInvitation.id))
      .limit(limit + 1);
    const items = rows.slice(0, limit).map(toFamilyInvitation);
    const last = rows[Math.min(rows.length, limit) - 1];
    return { items, nextCursor: rows.length > limit && last ? encodeCursor([last.id]) : null };
  }

  async insert(f: FamilyInvitation): Promise<void> {
    await this.db.insert(s.familyInvitation).values({
      id: f.id,
      tenantId: this.tenantId,
      propertyId: f.propertyId,
      unitId: f.unitId,
      invitedByMemberId: f.invitedByMemberId,
      inviteeName: f.inviteeName,
      inviteeMobile: f.inviteeMobile,
      inviteeEmail: f.inviteeEmail,
      status: f.status,
      version: f.version,
    });
  }

  async update(f: FamilyInvitation, expectedVersion: number): Promise<boolean> {
    const rows = await this.db
      .update(s.familyInvitation)
      .set({ status: f.status, version: f.version, decidedBy: this.actorUserId, updatedAt: new Date() })
      .where(and(eq(s.familyInvitation.id, f.id), eq(s.familyInvitation.version, expectedVersion), this.scope()))
      .returning({ id: s.familyInvitation.id });
    return rows.length === 1;
  }
}

/** MEM-07 property settings (`residency.property_setting`, one row per property and key). */
export class DrizzlePropertySettingRepository implements PropertySettingRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly propertyId: string | null,
  ) {}

  async getBoolean(key: 'family_invites_require_approval'): Promise<boolean | null> {
    if (!this.propertyId) return null;
    const [r] = await this.db
      .select({ value: s.propertySetting.value })
      .from(s.propertySetting)
      .where(and(eq(s.propertySetting.propertyId, this.propertyId), eq(s.propertySetting.key, key)));
    return typeof r?.value === 'boolean' ? r.value : null;
  }

  async setBoolean(key: 'family_invites_require_approval', value: boolean, updatedByUserId: string): Promise<void> {
    if (!this.propertyId) return;
    await this.db
      .insert(s.propertySetting)
      .values({
        tenantId: this.tenantId,
        propertyId: this.propertyId,
        key,
        value,
        updatedBy: updatedByUserId,
      })
      .onConflictDoUpdate({
        target: [s.propertySetting.propertyId, s.propertySetting.key],
        set: { value, updatedBy: updatedByUserId, updatedAt: new Date() },
      });
  }
}

/** Inbox of the residency consumers (ADR-0006). The primary key (consumer, event) makes a redelivery a no-op. */
export class DrizzleInboxRepository implements InboxRepository {
  constructor(private readonly db: Db) {}

  async seen(consumer: string, eventId: string): Promise<boolean> {
    const [r] = await this.db
      .select({ eventId: s.inboxEvent.eventId })
      .from(s.inboxEvent)
      .where(and(eq(s.inboxEvent.consumer, consumer), eq(s.inboxEvent.eventId, eventId)));
    return r !== undefined;
  }

  async record(consumer: string, eventId: string, tenantId: string): Promise<void> {
    await this.db.insert(s.inboxEvent).values({ consumer, eventId, tenantId });
  }
}
