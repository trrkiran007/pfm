import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { expectStatus, type Body } from './support/registry';
import { buildWorld, createProperty, createStaff, login, type World } from './support/world';

/**
 * I2 architecture-review fixes for residency access (M7, M8): archiving needs member:delete, and the consumer
 * `/me` scope follows the CONSUMER grants actually held per property (ADR-0012 addendum M1).
 */
let h: Harness;
let w: World;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
}, 240_000);
afterAll(async () => {
  h?.clock.reset();
  await h?.close();
});

const admin = () => w.alpha.admin.accessToken;
let counter = 0;
const newMobile = () => `+919733${String(++counter + 200000).padStart(6, '0')}`;

async function member(pid: string, body: object = {}): Promise<Body> {
  return expectStatus(
    await h.post(`/properties/${pid}/members`, admin(), { name: `Review ${counter}`, mobile: newMobile(), ...body }),
    201,
  );
}

describe('M8 / MEM-09: archiving a member requires member:delete', () => {
  it('M8 / MEM-09: front desk and accountant cannot archive a member; property manager and tenant admin can', async () => {
    const pid = await createProperty(h, admin(), 'Archive Review');
    const frontDesk = await createStaff(h, admin(), 'FRONT_DESK', [pid], 'fdarch');
    const accountant = await createStaff(h, admin(), 'ACCOUNTANT', [pid], 'accarch');
    const pm = await createStaff(h, admin(), 'PROPERTY_MANAGER', [pid], 'pmarch');

    for (const who of [frontDesk, accountant]) {
      const m = await member(pid);
      const res = await h.post(`/properties/${pid}/members/${m.id}/status`, who.accessToken, {
        status: 'archived',
        version: m.version,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      const after = await h.get(`/properties/${pid}/members/${m.id}`, admin());
      expect(after.body.status).toBe('invited');
    }

    // Suspension is still a member:update and stays open to front desk.
    const fd = await member(pid);
    await expectStatus(
      await h.post(`/properties/${pid}/members/${fd.id}/status`, frontDesk.accessToken, {
        status: 'active',
        version: fd.version,
      }),
      200,
    );

    const toArchive = await member(pid);
    await expectStatus(
      await h.post(`/properties/${pid}/members/${toArchive.id}/status`, pm.accessToken, {
        status: 'archived',
        version: toArchive.version,
      }),
      200,
    );
    const toArchive2 = await member(pid);
    await expectStatus(
      await h.post(`/properties/${pid}/members/${toArchive2.id}/status`, admin(), {
        status: 'archived',
        version: toArchive2.version,
      }),
      200,
    );
  });
});

describe('M7 / ADR-0012 addendum M1: /me follows the CONSUMER grants held per property', () => {
  it('M7 / IAM-05: revoking CONSUMER on one property removes its units from /me/units and from activeUnitIdsForUser', async () => {
    const p1 = await createProperty(h, admin(), 'Me Review A');
    const p2 = await createProperty(h, admin(), 'Me Review B');
    const resident = await createStaff(h, admin(), 'CONSUMER', [p1, p2], 'resmul');
    const userId = resident.userId;

    const unit1 = randomUUID();
    const unit2 = randomUUID();
    for (const [pid, unitId] of [
      [p1, unit1],
      [p2, unit2],
    ] as const) {
      const m = await member(pid);
      await h.db.superPool.query(
        `UPDATE residency.member SET user_id = $1, status = 'active' WHERE id = $2`,
        [userId, m.id],
      );
      await h.db.superPool.query(
        `INSERT INTO residency.occupancy (id, tenant_id, property_id, unit_id, member_id, type, start_date, end_date, is_primary, version)
         VALUES ($1, $2, $3, $4, $5, 'owner', '2026-01-01', NULL, true, 1)`,
        [randomUUID(), w.alpha.tenantId, pid, unitId, m.id],
      );
    }

    const token = (await login(h, resident.email, resident.password)).accessToken;
    const before = await h.get('/me/units', token);
    expect(before.status).toBe(200);
    expect(before.body.items.map((i: { unitId: string }) => i.unitId).sort()).toEqual([unit1, unit2].sort());

    await h.db.superPool.query(
      `UPDATE identity.role_assignment SET status = 'revoked', revoked_at = now()
        WHERE user_id = $1 AND property_id = $2 AND role = 'CONSUMER'`,
      [userId, p2],
    );

    const after = await h.get('/me/units', token);
    expect(after.status).toBe(200);
    expect(after.body.items.map((i: { unitId: string }) => i.unitId)).toEqual([unit1]);
    expect(after.body.items[0].propertyId).toBe(p1);

    const active = await h.built.services.residencyQueries.activeUnitIdsForUser(w.alpha.tenantId, userId, h.clock.now(), [
      p1,
    ]);
    expect(active).toEqual([unit1]);
  });
});
