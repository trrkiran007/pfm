import type { Page, PageRequest } from '@propsquare/application-kernel';
import type {
  MemberFilter,
  MemberRepository,
  OccupancyRepository,
  OccupancyWithMember,
} from '@propsquare/application-residency';
import type { Member, Occupancy } from '@propsquare/domain-residency';
import { and, asc, desc, eq, gt, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as s from './schema';

type Db = NodePgDatabase;

const encodeCursor = (parts: string[]) => Buffer.from(parts.join('\u0000')).toString('base64url');
const decodeCursor = (c: string | undefined, n: number): string[] | null => {
  if (!c) return null;
  const parts = Buffer.from(c, 'base64url').toString('utf8').split('\u0000');
  return parts.length === n ? parts : null;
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

  async byUserInTenant(userId: string): Promise<Member[]> {
    const rows = await this.db
      .select()
      .from(s.member)
      .where(and(eq(s.member.userId, userId), eq(s.member.tenantId, this.tenantId)))
      .orderBy(asc(s.member.createdAt), asc(s.member.id));
    return rows.map(toMember);
  }

  async byInvitation(invitationId: string): Promise<Member | null> {
    const [r] = await this.db.select().from(s.member).where(eq(s.member.invitationId, invitationId));
    return r ? toMember(r) : null;
  }

  async list(filter: MemberFilter, page: PageRequest): Promise<Page<Member>> {
    const limit = clampLimit(page.limit);
    const c = decodeCursor(page.cursor, 2);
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

  async countForTenant(): Promise<number> {
    const [r] = await this.db.select({ n: sql<number>`count(*)::int` }).from(s.member);
    return r?.n ?? 0;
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

  async setInvitation(memberId: string, invitationId: string): Promise<void> {
    await this.db.update(s.member).set({ invitationId, updatedAt: new Date() }).where(eq(s.member.id, memberId));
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
