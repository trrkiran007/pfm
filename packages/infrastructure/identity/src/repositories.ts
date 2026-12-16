import { checkedCursor } from '@propsquare/platform';
import type { Page, PageRequest } from '@propsquare/application-kernel';
import type {
  Device,
  DeviceRepository,
  InvitationIssuanceRepository,
  InvitationRepository,
  OtpRepository,
  PlatformAdminRepository,
  RoleAssignmentRepository,
  SessionRepository,
  UserRepository,
} from '@propsquare/application-identity';
import type {
  Identifier,
  Invitation,
  InvitationStatus,
  OtpChallenge,
  OtpPurpose,
  RefreshTokenRecord,
  RevokeReason,
  RoleAssignment,
  Session,
  User,
} from '@propsquare/domain-identity';
import type { TenantRole } from '@propsquare/shared-kernel';
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, ne, sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as s from './schema';

type Db = NodePgDatabase;
const clamp = (n: number) => Math.min(Math.max(Math.trunc(n) || 50, 1), 200);

const toUser = (r: typeof s.user.$inferSelect): User => ({
  id: r.id,
  email: r.email,
  mobile: r.mobile,
  emailVerifiedAt: r.emailVerifiedAt,
  mobileVerifiedAt: r.mobileVerifiedAt,
  passwordHash: r.passwordHash,
  displayName: r.displayName,
  status: r.status as User['status'],
  failedLoginCount: r.failedLoginCount,
  failedLoginWindowStart: r.failedLoginWindowStart,
  lockedUntil: r.lockedUntil,
  mfaEnabled: r.mfaEnabled,
  mfaSecretEnc: r.mfaSecretEnc,
  version: r.version,
});

const userRow = (u: User) => ({
  email: u.email,
  mobile: u.mobile,
  emailVerifiedAt: u.emailVerifiedAt,
  mobileVerifiedAt: u.mobileVerifiedAt,
  passwordHash: u.passwordHash,
  displayName: u.displayName,
  status: u.status,
  failedLoginCount: u.failedLoginCount,
  failedLoginWindowStart: u.failedLoginWindowStart,
  lockedUntil: u.lockedUntil,
  mfaEnabled: u.mfaEnabled,
  mfaSecretEnc: u.mfaSecretEnc ? Buffer.from(u.mfaSecretEnc) : null,
  version: u.version,
});

export class DrizzleUserRepository implements UserRepository {
  constructor(private readonly db: Db) {}
  async get(id: string) {
    const [r] = await this.db
      .select()
      .from(s.user)
      .where(and(eq(s.user.id, id), isNull(s.user.deletedAt)));
    return r ? toUser(r) : null;
  }
  async getMany(ids: readonly string[]) {
    if (ids.length === 0) return [];
    return (
      await this.db
        .select()
        .from(s.user)
        .where(inArray(s.user.id, [...ids]))
    ).map(toUser);
  }
  async findByIdentifier(id: Identifier) {
    // citext makes the email comparison case-insensitive.
    const col = id.kind === 'email' ? s.user.email : s.user.mobile;
    const [r] = await this.db
      .select()
      .from(s.user)
      .where(and(eq(col, id.value), isNull(s.user.deletedAt)));
    return r ? toUser(r) : null;
  }
  async lockByIdentifier(id: Identifier) {
    const col = id.kind === 'email' ? s.user.email : s.user.mobile;
    const [r] = await this.db
      .select()
      .from(s.user)
      .where(and(eq(col, id.value), isNull(s.user.deletedAt)))
      .for('update');
    return r ? toUser(r) : null;
  }
  async insert(u: User) {
    await this.db.insert(s.user).values({ id: u.id, ...userRow(u) });
  }
  async update(u: User, expectedVersion: number) {
    const res = await this.db
      .update(s.user)
      .set({ ...userRow(u), updatedAt: new Date() })
      .where(and(eq(s.user.id, u.id), eq(s.user.version, expectedVersion)))
      .returning({ id: s.user.id });
    return res.length === 1;
  }
}

export class DrizzlePlatformAdminRepository implements PlatformAdminRepository {
  constructor(private readonly db: Db) {}
  async isPlatformAdmin(userId: string) {
    return (await this.db.select().from(s.platformAdmin).where(eq(s.platformAdmin.userId, userId))).length === 1;
  }
  async add(userId: string) {
    await this.db.insert(s.platformAdmin).values({ userId }).onConflictDoNothing();
  }
}

const toOtp = (r: typeof s.otpChallenge.$inferSelect): OtpChallenge => ({ ...r, purpose: r.purpose as OtpPurpose });

export class DrizzleOtpRepository implements OtpRepository {
  constructor(private readonly db: Db) {}
  async countSince(identifierHash: string, since: Date) {
    const [r] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(s.otpChallenge)
      .where(and(eq(s.otpChallenge.identifierHash, identifierHash), gte(s.otpChallenge.createdAt, since)));
    return r?.n ?? 0;
  }
  async insert(ch: OtpChallenge) {
    await this.db.insert(s.otpChallenge).values(ch);
  }
  async get(id: string) {
    const [r] = await this.db.select().from(s.otpChallenge).where(eq(s.otpChallenge.id, id));
    return r ? toOtp(r) : null;
  }
  async lock(id: string) {
    const [r] = await this.db.select().from(s.otpChallenge).where(eq(s.otpChallenge.id, id)).for('update');
    return r ? toOtp(r) : null;
  }
  async update(ch: OtpChallenge) {
    await this.db
      .update(s.otpChallenge)
      .set({ attempts: ch.attempts, consumedAt: ch.consumedAt })
      .where(eq(s.otpChallenge.id, ch.id));
  }
}

const toSession = (r: typeof s.session.$inferSelect): Session => ({
  ...r,
  scope: r.scope as Session['scope'],
  status: r.status as Session['status'],
  revokedReason: r.revokedReason as RevokeReason | null,
});

export class DrizzleSessionRepository implements SessionRepository {
  constructor(private readonly db: Db) {}
  async insert(x: Session) {
    await this.db.insert(s.session).values(x);
  }
  async get(id: string) {
    const [r] = await this.db.select().from(s.session).where(eq(s.session.id, id));
    return r ? toSession(r) : null;
  }
  async lock(id: string) {
    const [r] = await this.db.select().from(s.session).where(eq(s.session.id, id)).for('update');
    return r ? toSession(r) : null;
  }
  async update(x: Session) {
    const { id, ...rest } = x;
    await this.db.update(s.session).set(rest).where(eq(s.session.id, id));
  }
  async listActiveForUser(userId: string, now: Date) {
    return (
      await this.db
        .select()
        .from(s.session)
        .where(
          and(
            eq(s.session.userId, userId),
            eq(s.session.status, 'active'),
            gt(s.session.expiresAt, now),
            gt(s.session.absoluteExpiresAt, now),
          ),
        )
        .orderBy(desc(s.session.lastUsedAt))
    ).map(toSession);
  }
  async revokeForUser(
    userId: string,
    reason: RevokeReason,
    opts: { exceptSessionId?: string; tenantId?: string; deviceId?: string } = {},
  ) {
    const conds: SQL[] = [eq(s.session.userId, userId), eq(s.session.status, 'active')];
    if (opts.exceptSessionId) conds.push(ne(s.session.id, opts.exceptSessionId));
    if (opts.tenantId) conds.push(eq(s.session.tenantId, opts.tenantId));
    if (opts.deviceId) conds.push(eq(s.session.deviceId, opts.deviceId));
    const res = await this.db
      .update(s.session)
      .set({ status: 'revoked', revokedReason: reason })
      .where(and(...conds))
      .returning({ id: s.session.id });
    return res.length;
  }
  async insertRefreshToken(r: RefreshTokenRecord) {
    await this.db.insert(s.refreshToken).values(r);
  }
  async lockRefreshToken(hash: string) {
    const [r] = await this.db.select().from(s.refreshToken).where(eq(s.refreshToken.hash, hash)).for('update');
    return r ?? null;
  }
  async markRotated(hash: string, at: Date) {
    await this.db
      .update(s.refreshToken)
      .set({ rotatedAt: at })
      .where(and(eq(s.refreshToken.hash, hash), isNull(s.refreshToken.rotatedAt)));
  }
}

export class DrizzleDeviceRepository implements DeviceRepository {
  constructor(private readonly db: Db) {}
  async insert(d: Device) {
    await this.db.insert(s.device).values(d);
  }
  async get(id: string) {
    const [r] = await this.db.select().from(s.device).where(eq(s.device.id, id));
    return r ?? null;
  }
  async listForUser(userId: string) {
    return this.db.select().from(s.device).where(eq(s.device.userId, userId)).orderBy(desc(s.device.lastSeenAt));
  }
  async revoke(id: string, at: Date) {
    await this.db
      .update(s.device)
      .set({ revokedAt: at })
      .where(and(eq(s.device.id, id), isNull(s.device.revokedAt)));
  }
  async touch(id: string, at: Date, appVersion: string | null) {
    await this.db
      .update(s.device)
      .set({ lastSeenAt: at, ...(appVersion ? { appVersion } : {}) })
      .where(eq(s.device.id, id));
  }
}

const toAssignment = (r: typeof s.roleAssignment.$inferSelect): RoleAssignment => ({
  id: r.id,
  tenantId: r.tenantId,
  userId: r.userId,
  role: r.role as TenantRole,
  propertyId: r.propertyId,
  status: r.status as RoleAssignment['status'],
  grantedBy: r.grantedBy,
});

export class DrizzleRoleAssignmentRepository implements RoleAssignmentRepository {
  constructor(private readonly db: Db) {}
  async listActiveForUser(userId: string) {
    return (
      await this.db
        .select()
        .from(s.roleAssignment)
        .where(and(eq(s.roleAssignment.userId, userId), eq(s.roleAssignment.status, 'active')))
    ).map(toAssignment);
  }
  async listActiveForUserInTenant(userId: string, tenantId: string) {
    return (
      await this.db
        .select()
        .from(s.roleAssignment)
        .where(
          and(
            eq(s.roleAssignment.userId, userId),
            eq(s.roleAssignment.tenantId, tenantId),
            eq(s.roleAssignment.status, 'active'),
          ),
        )
    ).map(toAssignment);
  }
  async insert(a: RoleAssignment) {
    await this.db.insert(s.roleAssignment).values({
      id: a.id,
      tenantId: a.tenantId,
      userId: a.userId,
      role: a.role,
      propertyId: a.propertyId,
      status: a.status,
      grantedBy: a.grantedBy,
    });
  }
  async revokeForUserInTenant(userId: string, tenantId: string, by: string) {
    const rows = await this.db
      .update(s.roleAssignment)
      .set({ status: 'revoked', revokedAt: new Date(), revokedBy: by })
      .where(
        and(
          eq(s.roleAssignment.userId, userId),
          eq(s.roleAssignment.tenantId, tenantId),
          eq(s.roleAssignment.status, 'active'),
        ),
      )
      .returning();
    return rows.map(toAssignment);
  }
  /** I5 slice 6 fix (m1): of these users, those with a staff assignment (active or not) in the tenant in context. */
  async userIdsAssignedInTenant(userIds: readonly string[]): Promise<Set<string>> {
    if (userIds.length === 0) return new Set();
    const rows = await this.db
      .selectDistinct({ userId: s.roleAssignment.userId })
      .from(s.roleAssignment)
      .where(
        and(
          inArray(s.roleAssignment.userId, [...userIds]),
          ne(s.roleAssignment.role, 'CONSUMER'),
          sql`${s.roleAssignment.tenantId} = platform.current_tenant_id()`,
        ),
      );
    return new Set(rows.map((r) => r.userId));
  }
  async countActiveStaffUsers() {
    const [r] = await this.db
      .select({ n: sql<number>`count(DISTINCT ${s.roleAssignment.userId})::int` })
      .from(s.roleAssignment)
      .where(
        and(
          eq(s.roleAssignment.status, 'active'),
          ne(s.roleAssignment.role, 'CONSUMER'),
          sql`${s.roleAssignment.tenantId} = platform.current_tenant_id()`,
        ),
      );
    return r?.n ?? 0;
  }
  async listUsersInTenant(
    filter: { staffOnly: boolean; propertyIds: readonly string[] | null },
    page: PageRequest,
  ): Promise<Page<{ userId: string; assignments: RoleAssignment[] }>> {
    const limit = clamp(page.limit);
    const conds: SQL[] = [
      eq(s.roleAssignment.status, 'active'),
      sql`${s.roleAssignment.tenantId} = platform.current_tenant_id()`,
    ];
    if (filter.staffOnly) conds.push(ne(s.roleAssignment.role, 'CONSUMER'));
    if (filter.propertyIds !== null) {
      if (filter.propertyIds.length === 0) return { items: [], nextCursor: null };
      conds.push(inArray(s.roleAssignment.propertyId, [...filter.propertyIds]));
    }
    const afterUserId = decodeIdCursor(page.cursor);
    if (afterUserId) conds.push(gt(s.roleAssignment.userId, afterUserId));
    const userIds = (
      await this.db
        .selectDistinct({ userId: s.roleAssignment.userId })
        .from(s.roleAssignment)
        .where(and(...conds))
        .orderBy(asc(s.roleAssignment.userId))
        .limit(limit + 1)
    ).map((r) => r.userId);
    const pageIds = userIds.slice(0, limit);
    if (pageIds.length === 0) return { items: [], nextCursor: null };
    const rows = (
      await this.db
        .select()
        .from(s.roleAssignment)
        .where(
          and(
            inArray(s.roleAssignment.userId, pageIds),
            eq(s.roleAssignment.status, 'active'),
            sql`${s.roleAssignment.tenantId} = platform.current_tenant_id()`,
          ),
        )
    ).map(toAssignment);
    const last = pageIds[pageIds.length - 1];
    return {
      items: pageIds.map((userId) => ({ userId, assignments: rows.filter((a) => a.userId === userId) })),
      nextCursor: userIds.length > limit && last ? Buffer.from(last).toString('base64url') : null,
    };
  }
  async lockTenantStaff(tenantId: string) {
    await this.db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`staff:${tenantId}`}, 0))`);
  }
}

const toInvitation = (r: typeof s.invitation.$inferSelect): Invitation => ({
  id: r.id,
  tenantId: r.tenantId,
  target: { kind: r.targetKind as 'email' | 'mobile', value: r.targetValue },
  role: r.role as TenantRole,
  propertyIds: r.propertyIds,
  status: r.status as InvitationStatus,
  expiresAt: r.expiresAt,
  invitedBy: r.invitedBy,
  acceptedBy: r.acceptedBy,
  version: r.version,
});

export class DrizzleInvitationRepository implements InvitationRepository {
  constructor(private readonly db: Db) {}
  async insert(inv: Invitation, tokenHash: string, sourceEventId?: string, memberMobile?: string | null) {
    await this.db.insert(s.invitation).values({
      id: inv.id,
      tenantId: inv.tenantId,
      targetKind: inv.target.kind,
      targetValue: inv.target.value,
      role: inv.role,
      propertyIds: [...inv.propertyIds],
      status: inv.status,
      expiresAt: inv.expiresAt,
      invitedBy: inv.invitedBy,
      version: inv.version,
      sourceEventId: sourceEventId ?? null,
      memberMobile: memberMobile ?? null,
    });
    await this.db.insert(s.invitationToken).values({ tokenHash, invitationId: inv.id, tenantId: inv.tenantId });
  }
  async findBySourceEvent(eventId: string) {
    const [r] = await this.db.select().from(s.invitation).where(eq(s.invitation.sourceEventId, eventId));
    return r ? { invitation: toInvitation(r), sentAt: r.sentAt } : null;
  }
  /** OQ-398 (R36): read under the caller's tenant RLS (another tenant's invitation reads null). */
  async memberMobileOf(id: string): Promise<string | null> {
    const [r] = await this.db
      .select({ m: s.invitation.memberMobile })
      .from(s.invitation)
      .where(eq(s.invitation.id, id));
    return r?.m ?? null;
  }
  /** R39: under the caller's tenant RLS (another tenant's invitation is untouched). */
  async clearMemberMobile(id: string) {
    await this.db.update(s.invitation).set({ memberMobile: null }).where(eq(s.invitation.id, id));
  }
  async markSent(id: string, at: Date) {
    await this.db.update(s.invitation).set({ sentAt: at }).where(eq(s.invitation.id, id));
  }
  /** R34: nothing was sent; it waits for an in-person share (never on a sent invitation). */
  async markAwaitingInPerson(id: string, at: Date) {
    await this.db
      .update(s.invitation)
      .set({ deliveryStatus: 'awaiting_in_person', updatedAt: at })
      .where(and(eq(s.invitation.id, id), isNull(s.invitation.sentAt), isNull(s.invitation.deliveryStatus)));
  }
  async deliveryOf(id: string): Promise<'awaiting_in_person' | 'shared_in_person' | null> {
    const [r] = await this.db
      .select({ d: s.invitation.deliveryStatus })
      .from(s.invitation)
      .where(eq(s.invitation.id, id));
    return r?.d === 'awaiting_in_person' || r?.d === 'shared_in_person' ? r.d : null;
  }
  /**
   * OQ-396: one read for a page of invitations. Arch n3 (fix pass): an explicit tenant predicate on top of RLS (another tenant's
   * ids, or no tenant context, read nothing).
   */
  async deliveriesOf(ids: readonly string[]) {
    const out = new Map<string, 'awaiting_in_person' | 'shared_in_person'>();
    if (ids.length === 0) return out;
    const rows = await this.db
      .select({ id: s.invitation.id, d: s.invitation.deliveryStatus })
      .from(s.invitation)
      .where(
        and(
          sql`${s.invitation.tenantId} = platform.current_tenant_id()`,
          inArray(s.invitation.id, [...ids]),
          isNotNull(s.invitation.deliveryStatus),
        ),
      );
    for (const r of rows) if (r.d === 'awaiting_in_person' || r.d === 'shared_in_person') out.set(r.id, r.d);
    return out;
  }
  /**
   * R34: a fresh token hash replaces the invitation's (the old one stops resolving). The invitation must be visible under the
   * caller's tenant RLS and awaiting or already shared in person; false otherwise (another tenant's id changes nothing).
   */
  async replaceToken(invitationId: string, tokenHash: string, at: Date) {
    const marked = await this.db
      .update(s.invitation)
      .set({ deliveryStatus: 'shared_in_person', updatedAt: at })
      .where(and(eq(s.invitation.id, invitationId), isNotNull(s.invitation.deliveryStatus)))
      .returning({ tenantId: s.invitation.tenantId });
    const tenantId = marked[0]?.tenantId;
    if (!tenantId) return false;
    const res = await this.db
      .update(s.invitationToken)
      .set({ tokenHash })
      .where(and(eq(s.invitationToken.invitationId, invitationId), eq(s.invitationToken.tenantId, tenantId)))
      .returning({ id: s.invitationToken.invitationId });
    return res.length === 1;
  }
  async get(id: string) {
    const [r] = await this.db.select().from(s.invitation).where(eq(s.invitation.id, id));
    return r ? toInvitation(r) : null;
  }
  async resolveToken(tokenHash: string) {
    const [r] = await this.db.select().from(s.invitationToken).where(eq(s.invitationToken.tokenHash, tokenHash));
    return r ? { invitationId: r.invitationId, tenantId: r.tenantId } : null;
  }
  async update(inv: Invitation, expectedVersion: number) {
    const res = await this.db
      .update(s.invitation)
      .set({ status: inv.status, acceptedBy: inv.acceptedBy, version: inv.version, updatedAt: new Date() })
      .where(and(eq(s.invitation.id, inv.id), eq(s.invitation.version, expectedVersion)))
      .returning({ id: s.invitation.id });
    return res.length === 1;
  }
  async list(filter: { status?: InvitationStatus }, page: PageRequest): Promise<Page<Invitation>> {
    const limit = clamp(page.limit);
    const conds: SQL[] = [];
    const now = new Date();
    if (filter.status === 'expired') conds.push(eq(s.invitation.status, 'pending'), lt(s.invitation.expiresAt, now));
    else if (filter.status === 'pending')
      conds.push(eq(s.invitation.status, 'pending'), gt(s.invitation.expiresAt, now));
    else if (filter.status) conds.push(eq(s.invitation.status, filter.status));
    const beforeId = decodeIdCursor(page.cursor);
    if (beforeId) conds.push(lt(s.invitation.id, beforeId));
    const rows = await this.db
      .select()
      .from(s.invitation)
      .where(and(...conds))
      .orderBy(desc(s.invitation.id))
      .limit(limit + 1);
    const items = rows.slice(0, limit).map(toInvitation);
    const last = items[items.length - 1];
    return { items, nextCursor: rows.length > limit && last ? Buffer.from(last.id).toString('base64url') : null };
  }
  async findPending(target: Identifier, role: TenantRole, now: Date) {
    const [r] = await this.db
      .select()
      .from(s.invitation)
      .where(
        and(
          eq(s.invitation.targetKind, target.kind),
          eq(s.invitation.targetValue, target.value),
          eq(s.invitation.role, role),
          eq(s.invitation.status, 'pending'),
          gt(s.invitation.expiresAt, now),
        ),
      )
      .limit(1);
    return r ? toInvitation(r) : null;
  }
  async countPendingStaff(now: Date) {
    const [r] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(s.invitation)
      .where(
        and(eq(s.invitation.status, 'pending'), gt(s.invitation.expiresAt, now), ne(s.invitation.role, 'CONSUMER')),
      );
    return r?.n ?? 0;
  }
}

/** API-08: the id lists page on one uuid. */
function decodeIdCursor(c: string | undefined): string | null {
  return c ? (checkedCursor([Buffer.from(c, 'base64url').toString('utf8')], ['uuid'])?.[0] ?? null) : null;
}

/**
 * R68 (I7 exit, S-M1; migration 0147): invitation issuances under the tenant's RLS. The lock serialises the issuing transactions of
 * one tenant so the count each admits is exact; the explicit tenant predicate restates what RLS already enforces.
 */
export class DrizzleInvitationIssuanceRepository implements InvitationIssuanceRepository {
  constructor(private readonly db: Db) {}

  async lockTenant() {
    await this.db.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended('invitation-issuance:' || platform.current_tenant_id()::text, 0))`,
    );
  }

  async countSince(userId: string, since: Date) {
    const t = s.invitationIssuance;
    const [r] = await this.db
      .select({
        byUser: sql<number>`count(*) FILTER (WHERE ${t.kind} <> 'refused' AND ${t.issuedBy} = ${userId})::int`,
        byTenant: sql<number>`count(*) FILTER (WHERE ${t.kind} <> 'refused')::int`,
        refused: sql<number>`count(*) FILTER (WHERE ${t.kind} = 'refused')::int`,
      })
      .from(t)
      .where(and(sql`${t.tenantId} = platform.current_tenant_id()`, gte(t.issuedAt, since)));
    return { byUser: r?.byUser ?? 0, byTenant: r?.byTenant ?? 0, refused: r?.refused ?? 0 };
  }

  async record(row: {
    readonly id: string;
    readonly invitationId: string | null;
    readonly issuedBy: string | null;
    readonly kind: 'created' | 'shared' | 'refused';
    readonly at: Date;
  }) {
    await this.db.insert(s.invitationIssuance).values({
      id: row.id,
      tenantId: sql`platform.current_tenant_id()` as unknown as string,
      invitationId: row.invitationId,
      issuedBy: row.issuedBy,
      kind: row.kind,
      issuedAt: row.at,
      createdBy: row.issuedBy,
      updatedBy: row.issuedBy,
    });
  }
}
