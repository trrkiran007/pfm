import type { IdentityTx } from '@propsquare/application-identity';
import {
  newChallenge,
  newInvitation,
  newSession,
  newUser,
  type RoleAssignment,
  type User,
} from '@propsquare/domain-identity';
import { UuidV7Generator } from '@propsquare/platform';
import { FixedClock } from '@propsquare/shared-kernel';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgIdentityUnitOfWork } from '../src';
import { startDb, type TestDb } from './support/db';

let db: TestDb;
let uow: PgIdentityUnitOfWork;
const ids = new UuidV7Generator();
const clock = new FixedClock(new Date('2026-05-01T10:00:00Z'));
const NOW = clock.now();
const T1 = '0193a1c2-7b4e-7c1d-9f00-00000000000a';
const T2 = '0193a1c2-7b4e-7c1d-9f00-00000000000b';
const P1 = '0193a1c2-7b4e-7c1d-9f00-0000000000a1';
const P2 = '0193a1c2-7b4e-7c1d-9f00-0000000000a2';

beforeAll(async () => {
  db = await startDb();
  uow = new PgIdentityUnitOfWork({ pool: db.appPool, kek: randomBytes(32), ids, clock });
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const global = <T>(fn: (tx: IdentityTx) => Promise<T>) => uow.run({ tenantId: null }, fn);
const inTenant = <T>(tenantId: string, fn: (tx: IdentityTx) => Promise<T>, userId?: string) =>
  uow.run({ tenantId, ...(userId ? { userId } : {}) }, fn);

async function user(email = `u${ids.next()}@example.test`): Promise<User> {
  const u = newUser(ids.next(), { kind: 'email', value: email }, 'Test', NOW);
  await global((tx) => tx.users.insert(u));
  return u;
}
const assignment = (
  userId: string,
  tenantId: string,
  role: RoleAssignment['role'],
  propertyId: string | null,
): RoleAssignment => ({
  id: ids.next(),
  tenantId,
  userId,
  role,
  propertyId,
  status: 'active',
  grantedBy: null,
});

describe('IAM-01 users', () => {
  it('IAM-01: insert and look up by id and by identifier; emails are case-insensitive (citext), mobiles exact', async () => {
    const u = newUser(ids.next(), { kind: 'email', value: 'Case.Test@Example.test' }, ' Ada ', null);
    await global((tx) => tx.users.insert({ ...u, email: 'Case.Test@Example.test' }));
    const byId = await global((tx) => tx.users.get(u.id));
    expect(byId).toMatchObject({ id: u.id, displayName: 'Ada', status: 'active', mfaEnabled: false, version: 1 });
    const byEmail = await global((tx) => tx.users.findByIdentifier({ kind: 'email', value: 'case.test@example.test' }));
    expect(byEmail?.id).toBe(u.id);
    const m = newUser(ids.next(), { kind: 'mobile', value: '+919000000111' }, null, NOW);
    await global((tx) => tx.users.insert(m));
    expect((await global((tx) => tx.users.findByIdentifier({ kind: 'mobile', value: '+919000000111' })))?.id).toBe(
      m.id,
    );
    expect(await global((tx) => tx.users.findByIdentifier({ kind: 'mobile', value: '+919000000112' }))).toBeNull();
    expect(await global((tx) => tx.users.get(ids.next()))).toBeNull();
    expect((await global((tx) => tx.users.getMany([u.id, m.id]))).map((x) => x.id).sort()).toEqual([u.id, m.id].sort());
    expect(await global((tx) => tx.users.getMany([]))).toEqual([]);
  });

  it('IAM-01: one identity: duplicate email (any case) or mobile is rejected by a unique constraint', async () => {
    const u = await user('dup@example.test');
    await expect(
      global((tx) => tx.users.insert(newUser(ids.next(), { kind: 'email', value: 'DUP@example.test' }, null, NOW))),
    ).rejects.toMatchObject({ cause: { code: '23505' } });
    expect(u.email).toBe('dup@example.test');
  });

  it('IAM-01: a user needs an email or a mobile, and the mobile must be E.164 (database checks)', async () => {
    await expect(
      db.superPool.query(`INSERT INTO identity."user" (id, status) VALUES ($1, 'active')`, [ids.next()]),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      db.superPool.query(`INSERT INTO identity."user" (id, mobile, status) VALUES ($1, '9876543210', 'active')`, [
        ids.next(),
      ]),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('Section 11: update is optimistic: a stale version changes nothing and reports false', async () => {
    const u = await user();
    const ok = await global((tx) => tx.users.update({ ...u, displayName: 'New', version: 2 }, 1));
    expect(ok).toBe(true);
    const stale = await global((tx) => tx.users.update({ ...u, displayName: 'Stale', version: 2 }, 1));
    expect(stale).toBe(false);
    expect((await global((tx) => tx.users.get(u.id)))?.displayName).toBe('New');
  });

  it('IAM-01: ps_app cannot delete users or platform-admin grants cannot be written by the app (platform admins only via a privileged connection)', async () => {
    const u = await user();
    await expect(global((tx) => tx.platformAdmins.add(u.id))).rejects.toMatchObject({ cause: { code: '42501' } });
    await db.superPool.query('INSERT INTO identity.platform_admin (user_id) VALUES ($1)', [u.id]);
    expect(await global((tx) => tx.platformAdmins.isPlatformAdmin(u.id))).toBe(true);
    expect(await global((tx) => tx.platformAdmins.isPlatformAdmin(ids.next()))).toBe(false);
    await expect(db.appPool.query('DELETE FROM identity."user"')).rejects.toMatchObject({ code: '42501' });
  });
});

describe('BR-ACC-03 OTP challenges', () => {
  it('BR-ACC-03: counts challenges per identifier since a time, and persists attempts and consumption', async () => {
    const hash = `h${ids.next()}`;
    const mk = (at: Date) => newChallenge(ids.next(), hash, 'login', 'code', at);
    const old = mk(new Date(NOW.getTime() - 2 * 3600_000));
    const recent1 = mk(new Date(NOW.getTime() - 10 * 60_000));
    const recent2 = mk(NOW);
    await global(async (tx) => {
      for (const c of [old, recent1, recent2]) await tx.otps.insert(c);
    });
    expect(await global((tx) => tx.otps.countSince(hash, new Date(NOW.getTime() - 3600_000)))).toBe(2);
    expect(await global((tx) => tx.otps.countSince('other', new Date(0)))).toBe(0);
    await global((tx) => tx.otps.update({ ...recent2, attempts: 3, consumedAt: NOW }));
    expect(await global((tx) => tx.otps.get(recent2.id))).toMatchObject({
      attempts: 3,
      consumedAt: NOW,
      purpose: 'login',
    });
    expect(await global((tx) => tx.otps.get(ids.next()))).toBeNull();
  });

  it('BR-ACC-03: lock() serialises concurrent attempts on one challenge (row lock)', async () => {
    const c = newChallenge(ids.next(), 'lockhash', 'login', 'x', NOW);
    await global((tx) => tx.otps.insert(c));
    const order: string[] = [];
    const first = global(async (tx) => {
      await tx.otps.lock(c.id);
      order.push('first-locked');
      await new Promise((r) => setTimeout(r, 300));
      await tx.otps.update({ ...c, attempts: 1 });
      order.push('first-done');
    });
    await new Promise((r) => setTimeout(r, 80));
    const second = global(async (tx) => {
      const got = await tx.otps.lock(c.id);
      order.push(`second-saw-attempts-${got?.attempts}`);
    });
    await Promise.all([first, second]);
    expect(order).toEqual(['first-locked', 'first-done', 'second-saw-attempts-1']);
  });
});

describe('IAM-07 sessions, devices and refresh tokens', () => {
  async function session(u: User, over: { tenantId?: string } = {}) {
    const dev = {
      id: ids.next(),
      userId: u.id,
      platform: 'web',
      appVersion: null,
      name: 'd',
      createdAt: NOW,
      lastSeenAt: NOW,
      revokedAt: null,
    };
    const base = newSession(ids.next(), u.id, dev.id, NOW);
    const s = over.tenantId ? { ...base, tenantId: over.tenantId } : base;
    await global(async (tx) => {
      await tx.devices.insert(dev);
      await tx.sessions.insert(s);
    });
    return { s, dev };
  }

  it('IAM-07: only active, unexpired sessions are listed, newest use first', async () => {
    const u = await user();
    const a = await session(u);
    const b = await session(u);
    await global((tx) => tx.sessions.update({ ...b.s, lastUsedAt: new Date(NOW.getTime() + 1000) }));
    const list = await global((tx) => tx.sessions.listActiveForUser(u.id, NOW));
    expect(list.map((x) => x.id)).toEqual([b.s.id, a.s.id]);
    await global((tx) => tx.sessions.update({ ...a.s, status: 'revoked', revokedReason: 'logout' }));
    expect((await global((tx) => tx.sessions.listActiveForUser(u.id, NOW))).map((x) => x.id)).toEqual([b.s.id]);
    expect(
      await global((tx) => tx.sessions.listActiveForUser(u.id, new Date(NOW.getTime() + 31 * 24 * 3600_000))),
    ).toEqual([]);
  });

  it('IAM-07 / IAM-09: revokeForUser can be narrowed by tenant, device and an exception, and counts what it revoked', async () => {
    const u = await user();
    const s1 = await session(u, { tenantId: T1 });
    const s2 = await session(u, { tenantId: T2 });
    const s3 = await session(u, { tenantId: T1 });
    expect(
      await global((tx) => tx.sessions.revokeForUser(u.id, 'deactivated', { tenantId: T1, exceptSessionId: s3.s.id })),
    ).toBe(1);
    expect((await global((tx) => tx.sessions.get(s1.s.id)))?.status).toBe('revoked');
    expect((await global((tx) => tx.sessions.get(s1.s.id)))?.revokedReason).toBe('deactivated');
    expect((await global((tx) => tx.sessions.get(s2.s.id)))?.status).toBe('active');
    expect((await global((tx) => tx.sessions.get(s3.s.id)))?.status).toBe('active');
    expect(await global((tx) => tx.sessions.revokeForUser(u.id, 'device_signed_out', { deviceId: s2.dev.id }))).toBe(1);
    expect(await global((tx) => tx.sessions.revokeForUser(u.id, 'logout_all'))).toBe(1);
    expect(await global((tx) => tx.sessions.revokeForUser(u.id, 'logout_all'))).toBe(0);
    const other = await user();
    const so = await session(other);
    await global((tx) => tx.sessions.revokeForUser(u.id, 'logout_all'));
    expect((await global((tx) => tx.sessions.get(so.s.id)))?.status).toBe('active'); // never another user's
  });

  it('IAM-07: refresh tokens are stored by hash; markRotated stamps once; lockRefreshToken serialises concurrent rotation', async () => {
    const u = await user();
    const { s } = await session(u);
    const hash = `${ids.next()}-hash`;
    await global((tx) => tx.sessions.insertRefreshToken({ hash, sessionId: s.id, issuedAt: NOW, rotatedAt: null }));
    expect(await global((tx) => tx.sessions.lockRefreshToken(hash))).toMatchObject({
      hash,
      sessionId: s.id,
      rotatedAt: null,
    });
    expect(await global((tx) => tx.sessions.lockRefreshToken('missing'))).toBeNull();
    const t1 = new Date(NOW.getTime() + 1000);
    const t2 = new Date(NOW.getTime() + 2000);
    await global((tx) => tx.sessions.markRotated(hash, t1));
    await global((tx) => tx.sessions.markRotated(hash, t2)); // a second rotation does not overwrite the first
    expect((await global((tx) => tx.sessions.lockRefreshToken(hash)))?.rotatedAt).toEqual(t1);
  });

  it('API-02: devices list newest first, can be revoked once, and touch updates last seen (and app version when given)', async () => {
    const u = await user();
    const d1 = {
      id: ids.next(),
      userId: u.id,
      platform: 'ios',
      appVersion: '1.0.0',
      name: 'phone',
      createdAt: NOW,
      lastSeenAt: NOW,
      revokedAt: null,
    };
    const d2 = { ...d1, id: ids.next(), platform: 'android', lastSeenAt: new Date(NOW.getTime() + 5000) };
    await global(async (tx) => {
      await tx.devices.insert(d1);
      await tx.devices.insert(d2);
    });
    expect((await global((tx) => tx.devices.listForUser(u.id))).map((d) => d.id)).toEqual([d2.id, d1.id]);
    await global((tx) => tx.devices.touch(d1.id, new Date(NOW.getTime() + 9000), '1.1.0'));
    expect(await global((tx) => tx.devices.get(d1.id))).toMatchObject({
      appVersion: '1.1.0',
      lastSeenAt: new Date(NOW.getTime() + 9000),
    });
    await global((tx) => tx.devices.touch(d1.id, NOW, null));
    expect((await global((tx) => tx.devices.get(d1.id)))?.appVersion).toBe('1.1.0');
    const revokedAt = new Date(NOW.getTime() + 100);
    await global((tx) => tx.devices.revoke(d1.id, revokedAt));
    await global((tx) => tx.devices.revoke(d1.id, new Date(NOW.getTime() + 200)));
    expect((await global((tx) => tx.devices.get(d1.id)))?.revokedAt).toEqual(revokedAt);
    expect(await global((tx) => tx.devices.get(ids.next()))).toBeNull();
  });
});

describe('IAM-05 role assignments (RLS: tenant, own grants)', () => {
  it('IAM-05: a user reads their own grants across tenants through the own-grants policy, with no tenant context', async () => {
    const u = await user();
    await inTenant(T1, (tx) => tx.assignments.insert(assignment(u.id, T1, 'PROPERTY_MANAGER', P1)));
    await inTenant(T2, (tx) => tx.assignments.insert(assignment(u.id, T2, 'AUDITOR', P2)));
    const own = await uow.run({ tenantId: null, userId: u.id }, (tx) => tx.assignments.listActiveForUser(u.id));
    expect(own.map((a) => `${a.tenantId}:${a.role}`).sort()).toEqual(
      [`${T1}:PROPERTY_MANAGER`, `${T2}:AUDITOR`].sort(),
    );
    // Without the user in context nothing is visible.
    expect(await global((tx) => tx.assignments.listActiveForUser(u.id))).toEqual([]);
    // Within one tenant only that tenant's rows.
    expect(
      (await inTenant(T1, (tx) => tx.assignments.listActiveForUserInTenant(u.id, T1), u.id)).map((a) => a.role),
    ).toEqual(['PROPERTY_MANAGER']);
    expect(await inTenant(T1, (tx) => tx.assignments.listActiveForUserInTenant(u.id, T2))).toEqual([]);
  });

  it('IAM-05: one active assignment per (tenant, user, role, property); tenant admin has no property, others must have one', async () => {
    const u = await user();
    const a = assignment(u.id, T1, 'FRONT_DESK', P1);
    await inTenant(T1, (tx) => tx.assignments.insert(a));
    await expect(inTenant(T1, (tx) => tx.assignments.insert({ ...a, id: ids.next() }))).rejects.toMatchObject({
      cause: { code: '23505' },
    });
    await expect(
      inTenant(T1, (tx) => tx.assignments.insert(assignment(u.id, T1, 'TENANT_ADMIN', P1))),
    ).rejects.toMatchObject({ cause: { code: '23514' } });
    await expect(
      inTenant(T1, (tx) => tx.assignments.insert(assignment(u.id, T1, 'AUDITOR', null))),
    ).rejects.toMatchObject({ cause: { code: '23514' } });
    await inTenant(T1, (tx) => tx.assignments.insert(assignment(u.id, T1, 'TENANT_ADMIN', null)));
  });

  it('IAM-09: revokeForUserInTenant marks history (revoked, by, when), returns the revoked rows, and never touches other tenants', async () => {
    const u = await user();
    const actor = await user();
    await inTenant(T1, async (tx) => {
      await tx.assignments.insert(assignment(u.id, T1, 'FRONT_DESK', P1));
      await tx.assignments.insert(assignment(u.id, T1, 'AUDITOR', P2));
    });
    await inTenant(T2, (tx) => tx.assignments.insert(assignment(u.id, T2, 'AUDITOR', P1)));
    const revoked = await inTenant(T1, (tx) => tx.assignments.revokeForUserInTenant(u.id, T1, actor.id));
    expect(revoked.map((r) => r.role).sort()).toEqual(['AUDITOR', 'FRONT_DESK']);
    const rows = await db.superPool.query(
      `SELECT tenant_id, status, revoked_by, revoked_at FROM identity.role_assignment WHERE user_id = $1 ORDER BY tenant_id`,
      [u.id],
    );
    expect(rows.rows).toHaveLength(3); // history kept: nothing deleted
    expect(rows.rows.filter((r) => r.status === 'revoked')).toHaveLength(2);
    for (const r of rows.rows.filter((x) => x.status === 'revoked'))
      expect(r).toMatchObject({ tenant_id: T1, revoked_by: actor.id, revoked_at: expect.any(Date) });
    expect(await inTenant(T1, (tx) => tx.assignments.revokeForUserInTenant(u.id, T1, actor.id))).toEqual([]);
    // After revocation the same role can be granted again.
    await inTenant(T1, (tx) => tx.assignments.insert(assignment(u.id, T1, 'FRONT_DESK', P1)));
  });

  it('IAM-05 / ORG-06: counts distinct active STAFF users in the tenant in context (consumers and revoked excluded)', async () => {
    const T = '0193a1c2-7b4e-7c1d-9f00-0000000000cc';
    const a = await user();
    const b = await user();
    const c = await user();
    await inTenant(T, async (tx) => {
      await tx.assignments.insert(assignment(a.id, T, 'FRONT_DESK', P1));
      await tx.assignments.insert(assignment(a.id, T, 'AUDITOR', P2)); // same person, two roles: counted once
      await tx.assignments.insert(assignment(b.id, T, 'CONSUMER', P1));
      await tx.assignments.insert(assignment(c.id, T, 'ACCOUNTANT', P1));
    });
    expect(await inTenant(T, (tx) => tx.assignments.countActiveStaffUsers())).toBe(2);
    await inTenant(T, (tx) => tx.assignments.revokeForUserInTenant(c.id, T, a.id));
    expect(await inTenant(T, (tx) => tx.assignments.countActiveStaffUsers())).toBe(1);
    expect(await inTenant(T1, (tx) => tx.assignments.countActiveStaffUsers())).toBeGreaterThanOrEqual(0);
  });

  it('m1 (I5 slice 6 fix, RCT-03): userIdsAssignedInTenant answers only the given users with a staff assignment (past or present) in the tenant in context', async () => {
    const T = '0193a1c2-7b4e-7c1d-9f00-0000000000ce';
    const staff = await user();
    const former = await user();
    const consumer = await user();
    const elsewhere = await user();
    await inTenant(T, async (tx) => {
      await tx.assignments.insert(assignment(staff.id, T, 'FRONT_DESK', P1));
      await tx.assignments.insert(assignment(former.id, T, 'ACCOUNTANT', P1));
      await tx.assignments.insert(assignment(consumer.id, T, 'CONSUMER', P1));
    });
    await inTenant(T2, (tx) => tx.assignments.insert(assignment(elsewhere.id, T2, 'FRONT_DESK', P1)));
    await inTenant(T, (tx) => tx.assignments.revokeForUserInTenant(former.id, T, staff.id));
    const asked = [staff.id, former.id, consumer.id, elsewhere.id, ids.next()];
    const got = await inTenant(T, (tx) => tx.assignments.userIdsAssignedInTenant(asked));
    expect([...got].sort()).toEqual([staff.id, former.id].sort());
    expect((await inTenant(T, (tx) => tx.assignments.userIdsAssignedInTenant([]))).size).toBe(0);
  });

  it('IAM-05: listUsersInTenant filters staff/consumers and visible properties, groups assignments and paginates by user', async () => {
    const T = '0193a1c2-7b4e-7c1d-9f00-0000000000dd';
    const users = [await user(), await user(), await user(), await user()];
    await inTenant(T, async (tx) => {
      await tx.assignments.insert(assignment(users[0]?.id as string, T, 'PROPERTY_MANAGER', P1));
      await tx.assignments.insert(assignment(users[0]?.id as string, T, 'AUDITOR', P2));
      await tx.assignments.insert(assignment(users[1]?.id as string, T, 'FRONT_DESK', P2));
      await tx.assignments.insert(assignment(users[2]?.id as string, T, 'CONSUMER', P1));
      await tx.assignments.insert(assignment(users[3]?.id as string, T, 'TENANT_ADMIN', null));
    });
    const staff = await inTenant(T, (tx) =>
      tx.assignments.listUsersInTenant({ staffOnly: true, propertyIds: null }, { limit: 50 }),
    );
    expect(staff.items.map((i) => i.userId).sort()).toEqual([users[0]?.id, users[1]?.id, users[3]?.id].sort());
    expect(staff.items.find((i) => i.userId === users[0]?.id)?.assignments).toHaveLength(2);
    const all = await inTenant(T, (tx) =>
      tx.assignments.listUsersInTenant({ staffOnly: false, propertyIds: null }, { limit: 50 }),
    );
    expect(all.items).toHaveLength(4);
    const p1Only = await inTenant(T, (tx) =>
      tx.assignments.listUsersInTenant({ staffOnly: false, propertyIds: [P1] }, { limit: 50 }),
    );
    expect(p1Only.items.map((i) => i.userId).sort()).toEqual([users[0]?.id, users[2]?.id].sort());
    expect(
      (
        await inTenant(T, (tx) =>
          tx.assignments.listUsersInTenant({ staffOnly: false, propertyIds: [] }, { limit: 50 }),
        )
      ).items,
    ).toEqual([]);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await inTenant(T, (tx) =>
        tx.assignments.listUsersInTenant(
          { staffOnly: false, propertyIds: null },
          { limit: 3, ...(cursor ? { cursor } : {}) },
        ),
      );
      seen.push(...page.items.map((i) => i.userId));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual([...seen].sort());
    expect(new Set(seen).size).toBe(4);
  });

  it('ORG-06: lockTenantStaff serialises concurrent staff-limit checks per tenant (advisory lock)', async () => {
    const T = '0193a1c2-7b4e-7c1d-9f00-0000000000ee';
    const order: string[] = [];
    const a = inTenant(T, async (tx) => {
      await tx.assignments.lockTenantStaff(T);
      order.push('a-locked');
      await new Promise((r) => setTimeout(r, 300));
      order.push('a-done');
    });
    await new Promise((r) => setTimeout(r, 80));
    const b = inTenant(T, async (tx) => {
      await tx.assignments.lockTenantStaff(T);
      order.push('b-locked');
    });
    await Promise.all([a, b]);
    expect(order).toEqual(['a-locked', 'a-done', 'b-locked']);
  });
});

describe('IAM-03 invitations', () => {
  const email = (n: string) => ({ kind: 'email', value: `${n}@example.test` }) as const;

  it('IAM-03: insert stores the token hash only; resolveToken is the one global lookup; get is tenant-scoped (RLS)', async () => {
    const inv = newInvitation(ids.next(), T1, email('inv1'), 'FRONT_DESK', [P1], null, NOW, 7);
    await inTenant(T1, (tx) => tx.invitations.insert(inv, 'tokenhash-1'));
    expect(await global((tx) => tx.invitations.resolveToken('tokenhash-1'))).toEqual({
      invitationId: inv.id,
      tenantId: T1,
    });
    expect(await global((tx) => tx.invitations.resolveToken('nope'))).toBeNull();
    expect(await inTenant(T1, (tx) => tx.invitations.get(inv.id))).toMatchObject({
      id: inv.id,
      role: 'FRONT_DESK',
      propertyIds: [P1],
      status: 'pending',
      target: { kind: 'email', value: 'inv1@example.test' },
    });
    expect(await inTenant(T2, (tx) => tx.invitations.get(inv.id))).toBeNull();
    expect(await global((tx) => tx.invitations.get(inv.id))).toBeNull();
    await expect(
      inTenant(T1, (tx) => tx.invitations.insert({ ...inv, id: ids.next() }, 'tokenhash-1')),
    ).rejects.toMatchObject({ cause: { code: '23505' } });
  });

  it('IAM-03: update persists status, acceptedBy and version; list filters by status with expiry semantics and paginates newest first', async () => {
    const T = '0193a1c2-7b4e-7c1d-9f00-0000000000ff';
    const mk = (n: string, days: number) => newInvitation(ids.next(), T, email(n), 'AUDITOR', [P1], null, NOW, days);
    const fresh = mk('fresh', 3650); // far future: pending now whatever the wall clock is
    const lapsed = mk('lapsed', -1); // already expired
    const revoked = mk('revoked', 3650);
    const accepted = mk('accepted', 3650);
    await inTenant(T, async (tx) => {
      for (const [i, n] of [fresh, lapsed, revoked, accepted].entries()) await tx.invitations.insert(n, `th-${T}-${i}`);
      await tx.invitations.update({ ...revoked, status: 'revoked', version: 2 }, 1);
      await tx.invitations.update({ ...accepted, status: 'accepted', acceptedBy: ids.next(), version: 2 }, 1);
    });
    const ids_ = async (status?: 'pending' | 'accepted' | 'revoked' | 'expired') =>
      (await inTenant(T, (tx) => tx.invitations.list(status ? { status } : {}, { limit: 50 }))).items.map((i) => i.id);
    expect(await ids_('pending')).toEqual([fresh.id]);
    expect(await ids_('expired')).toEqual([lapsed.id]);
    expect(await ids_('revoked')).toEqual([revoked.id]);
    expect(await ids_('accepted')).toEqual([accepted.id]);
    expect((await ids_()).sort()).toEqual([fresh.id, lapsed.id, revoked.id, accepted.id].sort());
    expect((await inTenant(T, (tx) => tx.invitations.get(accepted.id)))?.version).toBe(2);
    const p1 = await inTenant(T, (tx) => tx.invitations.list({}, { limit: 3 }));
    expect(p1.items).toHaveLength(3);
    const p2 = await inTenant(T, (tx) => tx.invitations.list({}, { limit: 3, cursor: p1.nextCursor as string }));
    expect(p2.items).toHaveLength(1);
    expect(p2.nextCursor).toBeNull();
    expect([...p1.items, ...p2.items].map((i) => i.id)).toEqual(
      [...p1.items, ...p2.items]
        .map((i) => i.id)
        .sort()
        .reverse(),
    );
  });

  it('ORG-06: countPendingStaff counts unexpired pending non-consumer invitations of the tenant in context', async () => {
    const T = '0193a1c2-7b4e-7c1d-9f00-0000000000f1';
    const mk = (n: string, role: 'AUDITOR' | 'CONSUMER', days: number) =>
      newInvitation(ids.next(), T, email(n), role, [P1], null, NOW, days);
    await inTenant(T, async (tx) => {
      await tx.invitations.insert(mk('c1', 'AUDITOR', 5), 'cs-1');
      await tx.invitations.insert(mk('c2', 'CONSUMER', 5), 'cs-2');
      await tx.invitations.insert(mk('c3', 'AUDITOR', -1), 'cs-3');
    });
    expect(await inTenant(T, (tx) => tx.invitations.countPendingStaff(NOW))).toBe(1);
    expect(await inTenant(T1, (tx) => tx.invitations.countPendingStaff(NOW))).toBeGreaterThanOrEqual(0);
  });
});

describe('ADR-0006 identity writes audit and outbox in the same transaction', () => {
  it('ADR-0006: a rolled back unit of work leaves no user, audit row or outbox event', async () => {
    const u = newUser(ids.next(), { kind: 'email', value: `rollback${ids.next()}@example.test` }, null, NOW);
    await expect(
      inTenant(T1, async (tx) => {
        await tx.users.insert(u);
        await tx.audit.record({
          action: 'identity.user.created',
          entityType: 'user',
          entityId: u.id,
          tenantId: T1,
          propertyId: null,
          actorUserId: null,
          actorKind: 'system',
          meta: { requestId: 'r', ip: null, userAgent: null },
        });
        await tx.outbox.append({
          type: 'identity.test.event.v1',
          tenantId: T1,
          propertyId: null,
          aggregateId: u.id,
          payload: {},
        });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await global((tx) => tx.users.get(u.id))).toBeNull();
    expect(
      (await db.superPool.query(`SELECT count(*)::int AS n FROM audit.audit_log WHERE entity_id = $1`, [u.id])).rows[0]
        .n,
    ).toBe(0);
    expect(
      (await db.superPool.query(`SELECT count(*)::int AS n FROM identity.outbox_event WHERE aggregate_id = $1`, [u.id]))
        .rows[0].n,
    ).toBe(0);
  });

  it('ADR-0006: a committed unit of work writes all three', async () => {
    const u = newUser(ids.next(), { kind: 'email', value: `commit${ids.next()}@example.test` }, null, NOW);
    await inTenant(T1, async (tx) => {
      await tx.users.insert(u);
      await tx.audit.record({
        action: 'identity.user.created',
        entityType: 'user',
        entityId: u.id,
        tenantId: T1,
        propertyId: null,
        actorUserId: null,
        actorKind: 'system',
        meta: { requestId: 'r', ip: null, userAgent: null },
      });
      await tx.outbox.append({
        type: 'identity.test.event.v1',
        tenantId: T1,
        propertyId: null,
        aggregateId: u.id,
        payload: { ok: true },
      });
    });
    expect(
      (await db.superPool.query(`SELECT count(*)::int AS n FROM audit.audit_log WHERE entity_id = $1`, [u.id])).rows[0]
        .n,
    ).toBe(1);
    const ev = await db.superPool.query(
      `SELECT tenant_id, type, payload FROM identity.outbox_event WHERE aggregate_id = $1`,
      [u.id],
    );
    expect(ev.rows).toEqual([{ tenant_id: T1, type: 'identity.test.event.v1', payload: { ok: true } }]);
  });
});

describe('R34 (M5) an invitation shared in person', () => {
  it('R34: awaiting_in_person is recorded (never sent_at); a fresh token replaces the old one, which stops resolving', async () => {
    const inv = newInvitation(
      ids.next(),
      T1,
      { kind: 'mobile', value: '+919700000042' },
      'CONSUMER',
      [P1],
      null,
      NOW,
      7,
    );
    await inTenant(T1, (tx) => tx.invitations.insert(inv, 'a'.repeat(64)));
    expect(await inTenant(T1, (tx) => tx.invitations.deliveryOf(inv.id))).toBeNull();
    await inTenant(T1, (tx) => tx.invitations.markAwaitingInPerson(inv.id, NOW));
    expect(await inTenant(T1, (tx) => tx.invitations.deliveryOf(inv.id))).toBe('awaiting_in_person');
    const sent = await db.superPool.query(`SELECT sent_at FROM identity.invitation WHERE id = $1`, [inv.id]);
    expect(sent.rows[0].sent_at).toBeNull();
    expect(await inTenant(T1, (tx) => tx.invitations.replaceToken(inv.id, 'b'.repeat(64), NOW))).toBe(true);
    expect(await global((tx) => tx.invitations.resolveToken('a'.repeat(64)))).toBeNull();
    expect(await global((tx) => tx.invitations.resolveToken('b'.repeat(64)))).toEqual({
      invitationId: inv.id,
      tenantId: T1,
    });
    expect(await inTenant(T1, (tx) => tx.invitations.deliveryOf(inv.id))).toBe('shared_in_person');
  });

  it('R34 / NFR-08: another tenant cannot mark or replace the token of an invitation (RLS)', async () => {
    const inv = newInvitation(
      ids.next(),
      T1,
      { kind: 'mobile', value: '+919700000043' },
      'CONSUMER',
      [P1],
      null,
      NOW,
      7,
    );
    await inTenant(T1, (tx) => tx.invitations.insert(inv, 'c'.repeat(64)));
    expect(await inTenant(T2, (tx) => tx.invitations.replaceToken(inv.id, 'd'.repeat(64), NOW))).toBe(false);
    await inTenant(T2, (tx) => tx.invitations.markAwaitingInPerson(inv.id, NOW));
    expect(await inTenant(T1, (tx) => tx.invitations.deliveryOf(inv.id))).toBeNull();
    expect(await global((tx) => tx.invitations.resolveToken('c'.repeat(64)))).toEqual({
      invitationId: inv.id,
      tenantId: T1,
    });
  });
});

describe('OQ-398 (R36) the member mobile kept with an email invitation', () => {
  const emailInvitation = (value: string) =>
    newInvitation(ids.next(), T1, { kind: 'email', value }, 'CONSUMER', [P1], null, NOW, 7);

  it('OQ-398: an email invitation stores the member mobile; one without it reads null', async () => {
    const inv = emailInvitation('oq398-a@example.test');
    await inTenant(T1, (tx) => tx.invitations.insert(inv, 'e'.repeat(64), undefined, '+919700000398'));
    expect(await inTenant(T1, (tx) => tx.invitations.memberMobileOf(inv.id))).toBe('+919700000398');
    const plain = emailInvitation('oq398-b@example.test');
    await inTenant(T1, (tx) => tx.invitations.insert(plain, 'f'.repeat(64)));
    expect(await inTenant(T1, (tx) => tx.invitations.memberMobileOf(plain.id))).toBeNull();
  });

  it('OQ-398 / NFR-08: another tenant reads nothing (RLS)', async () => {
    const inv = emailInvitation('oq398-c@example.test');
    await inTenant(T1, (tx) => tx.invitations.insert(inv, '1'.repeat(64), undefined, '+919700000399'));
    expect(await inTenant(T2, (tx) => tx.invitations.memberMobileOf(inv.id))).toBeNull();
  });

  it('OQ-398: the database keeps a member mobile only on an email invitation and only in E.164', async () => {
    const mobileTarget = newInvitation(
      ids.next(),
      T1,
      { kind: 'mobile', value: '+919700000400' },
      'CONSUMER',
      [P1],
      null,
      NOW,
      7,
    );
    await expect(
      inTenant(T1, (tx) => tx.invitations.insert(mobileTarget, '2'.repeat(64), undefined, '+919700000401')),
    ).rejects.toThrow();
    await expect(
      inTenant(T1, (tx) =>
        tx.invitations.insert(emailInvitation('oq398-d@example.test'), '3'.repeat(64), undefined, '9700000402'),
      ),
    ).rejects.toThrow();
  });
});

describe('R39 / OQ-398 the member mobile is cleared (data minimisation)', () => {
  it('R39: clearMemberMobile removes the kept mobile; another tenant clears nothing (RLS)', async () => {
    const inv = newInvitation(
      ids.next(),
      T1,
      { kind: 'email', value: 'r39-a@example.test' },
      'CONSUMER',
      [P1],
      null,
      NOW,
      7,
    );
    await inTenant(T1, (tx) => tx.invitations.insert(inv, '4'.repeat(64), undefined, '+919700000439'));
    await inTenant(T2, (tx) => tx.invitations.clearMemberMobile(inv.id));
    expect(await inTenant(T1, (tx) => tx.invitations.memberMobileOf(inv.id))).toBe('+919700000439');
    await inTenant(T1, (tx) => tx.invitations.clearMemberMobile(inv.id));
    expect(await inTenant(T1, (tx) => tx.invitations.memberMobileOf(inv.id))).toBeNull();
  });
});
