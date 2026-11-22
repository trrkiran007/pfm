import { SystemTenantDirectory, UuidV7Generator } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startWorkerDb, type WorkerDb } from './support/db';

let db: WorkerDb;
const ids = new UuidV7Generator();
const active: string[] = [];
let suspended: string;

beforeAll(async () => {
  db = await startWorkerDb();
  const insert = async (status: 'active' | 'suspended') => {
    const id = ids.next();
    await db.superPool.query(
      `INSERT INTO tenancy.tenant (id, legal_name, plan_id, status, country, default_currency, default_timezone,
         billing_contact, settings)
       SELECT $1, 'Synthetic Tenant', p.id, $2, 'IN', 'INR', 'Asia/Kolkata', '{}'::jsonb, '{}'::jsonb
       FROM tenancy.plan p ORDER BY p.id LIMIT 1`,
      [id, status],
    );
    return id;
  };
  active.push(await insert('active'), await insert('active'));
  suspended = await insert('suspended');
}, 240_000);

afterAll(async () => {
  await db?.stop();
});

describe('ADR-0006 scheduler tenant directory on ps_system', () => {
  it('ADR-0006: Given active and suspended tenants, When the scheduler enumerates, Then it gets only active tenant ids', async () => {
    const got = await new SystemTenantDirectory(db.systemPool).activeTenantIds();
    expect([...got].sort()).toEqual([...active].sort());
    expect(got).not.toContain(suspended);
  });

  it('@isolation NFR-08: ps_system can read tenant id and status only, not names or settings', async () => {
    await expect(db.systemPool.query('SELECT legal_name FROM tenancy.tenant')).rejects.toMatchObject({ code: '42501' });
    await expect(db.systemPool.query('SELECT settings FROM tenancy.tenant')).rejects.toMatchObject({ code: '42501' });
    await expect(db.systemPool.query(`UPDATE tenancy.tenant SET status = 'suspended'`)).rejects.toMatchObject({
      code: '42501',
    });
  });
});
