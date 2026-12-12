import { createResidencyQueries } from '@propsquare/application-residency';
import { UuidV7Generator } from '@propsquare/platform';
import { FixedClock } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgResidencyUnitOfWork } from '../src';
import { startDb, type TestDb } from './support/db';

/**
 * I7 slice 4 (R27 / OQ-374, NFR-08): the published memberIdsForUsers on PostgreSQL: one read through byUsersInProperty, the
 * memberIdForUser choice per user (not archived), only the property asked, only the tenant asked.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const clock = new FixedClock(new Date('2026-12-12T06:00:00Z'));

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

let seq = 0;
async function member(tenant: string, property: string, userId: string, status: string): Promise<string> {
  const id = ids.next();
  await db.superPool.query(
    `INSERT INTO residency.member (id, tenant_id, property_id, name, mobile, preferred_language, status, user_id, version, created_at)
     VALUES ($1, $2, $3, 'Batch Member', $4, 'en', $5, $6, 1, now() + ($7 || ' seconds')::interval)`,
    [id, tenant, property, `+9198${String(++seq).padStart(8, '0')}`, status, userId, String(seq)],
  );
  return id;
}

describe('R27 / OQ-374 memberIdsForUsers on PostgreSQL', () => {
  it('OQ-374 @isolation: one member per user of the property asked, of the tenant asked; archived and other properties ignored', async () => {
    const [tenant, other, property, elsewhere] = [ids.next(), ids.next(), ids.next(), ids.next()];
    const [u1, u2, u3, u4] = [ids.next(), ids.next(), ids.next(), ids.next()];
    // One member per user and property (member_user_per_property): the choice is the user's member, unless archived.
    const u1Active = await member(tenant, property, u1, 'active');
    const u2Invited = await member(tenant, property, u2, 'invited');
    await member(tenant, property, u3, 'archived');
    await member(tenant, elsewhere, u3, 'active');
    await member(other, property, u4, 'active');
    const q = createResidencyQueries(
      new PgResidencyUnitOfWork({ pool: db.appPool, kek: Buffer.alloc(32, 3), ids, clock }),
      clock,
      {
        timezones: async (_t, list) => new Map(list.map((p) => [p, 'Asia/Kolkata'] as const)),
      },
    );
    const found = await q.memberIdsForUsers({ tenantId: tenant, propertyId: property, userIds: [u1, u2, u3, u4] });
    expect(Object.fromEntries(found)).toEqual({ [u1]: u1Active, [u2]: u2Invited });
    for (const u of [u1, u2]) {
      expect(await q.memberIdForUser({ tenantId: tenant, propertyId: property, userId: u })).toBe(found.get(u));
    }
  });
});
