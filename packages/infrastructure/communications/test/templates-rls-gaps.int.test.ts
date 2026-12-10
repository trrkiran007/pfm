import { UuidV7Generator, withRequestTransaction, type RequestDbContext } from '@propsquare/platform';
import { FixedClock } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedPlatformTemplates } from '../src';
import { startDb, type TestDb } from './support/db';

/**
 * I7 slice 1 contract-tester gaps for migration 0115 (NFR-08, ADR-0004, BR-ACC-04). Placed by the fix pass (R13 / OQ-355); origin
 * packages/infrastructure/communications/test/templates-rls-gaps.int.test.ts.
 * - Mutant M1: a tenant must not turn its own override into a platform default (tenant_id and property_id set to NULL) —
 *   that row would then be read by every tenant (a cross-tenant write).
 * - A tenant must not move its override to another tenant, nor (with a property in context) to another property.
 * - DELETE and ps_system access are checked by behaviour, not only by information_schema grants.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const clock = new FixedClock(new Date('2026-12-10T04:30:00.000Z'));
const TENANT_A = ids.next();
const TENANT_B = ids.next();
const A_P1 = ids.next();
const A_P2 = ids.next();
const T = 'communications.notification_template';

const asApp = (ctx: RequestDbContext, sql: string, params: unknown[] = []) =>
  withRequestTransaction(db.appPool, ctx, async ({ client }) => client.query(sql, params));

async function override(tenantId: string, propertyId: string, key: string): Promise<string> {
  const id = ids.next();
  await db.superPool.query(
    `INSERT INTO ${T} (id, tenant_id, property_id, template_key, channel, language, subject, body)
     VALUES ($1, $2, $3, $4, 'email', 'en', 'Override subject', 'Override body')`,
    [id, tenantId, propertyId, key],
  );
  return id;
}

beforeAll(async () => {
  db = await startDb();
  await seedPlatformTemplates(db.appPool, { ids, clock });
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

describe('@isolation NFR-08 migration 0115: an override never leaves its tenant or property', () => {
  it('NFR-08: a tenant cannot turn its own override into a platform default (42501), and B never sees it', async () => {
    const id = await override(TENANT_A, A_P1, 'booking.rejected');
    await expect(
      asApp({ tenantId: TENANT_A }, `UPDATE ${T} SET tenant_id = NULL, property_id = NULL WHERE id = $1`, [id]),
    ).rejects.toMatchObject({ code: '42501' });
    const seenByB = await asApp({ tenantId: TENANT_B }, `SELECT count(*)::int AS n FROM ${T} WHERE id = $1`, [id]);
    expect(seenByB.rows[0].n).toBe(0);
  });

  it('NFR-08: a tenant cannot move its override to another tenant (42501)', async () => {
    const id = await override(TENANT_A, A_P1, 'booking.cancelled');
    await expect(
      asApp({ tenantId: TENANT_A }, `UPDATE ${T} SET tenant_id = $2 WHERE id = $1`, [id, TENANT_B]),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('ADR-0004: with a property in context, an override cannot be moved to another property, nor updated from it', async () => {
    const id = await override(TENANT_A, A_P1, 'booking.reminder');
    await expect(
      asApp({ tenantId: TENANT_A, propertyId: A_P1 }, `UPDATE ${T} SET property_id = $2 WHERE id = $1`, [id, A_P2]),
    ).rejects.toMatchObject({ code: '42501' });
    const fromP2 = await asApp(
      { tenantId: TENANT_A, propertyId: A_P2 },
      `UPDATE ${T} SET body = 'from p2' WHERE id = $1`,
      [id],
    );
    expect(fromP2.rowCount).toBe(0);
  });

  it('NFR-08: in platform scope the tenant overrides are invisible (only defaults and mappings)', async () => {
    const n = await asApp(
      { tenantId: null, scope: 'platform' },
      `SELECT count(*)::int AS n FROM ${T} WHERE tenant_id IS NOT NULL`,
    );
    expect(n.rows[0].n).toBe(0);
  });
});

describe('BR-ACC-04 / ADR-0004 migration 0115: no DELETE and no ps_system access, by behaviour', () => {
  it('BR-ACC-04: ps_app cannot DELETE its own override or a mapping (42501)', async () => {
    const id = await override(TENANT_A, A_P1, 'booking.approved');
    await expect(asApp({ tenantId: TENANT_A }, `DELETE FROM ${T} WHERE id = $1`, [id])).rejects.toMatchObject({
      code: '42501',
    });
    await expect(
      asApp({ tenantId: null, scope: 'platform' }, `DELETE FROM communications.whatsapp_template`),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('ADR-0004: ps_system cannot read either table (42501)', async () => {
    for (const table of ['notification_template', 'whatsapp_template'])
      await expect(
        withRequestTransaction(db.systemPool, { tenantId: TENANT_A }, ({ client }) =>
          client.query(`SELECT 1 FROM communications.${table} LIMIT 1`),
        ),
        table,
      ).rejects.toMatchObject({ code: '42501' });
  });
});
