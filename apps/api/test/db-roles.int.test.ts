import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDb, type TestDb } from './support/db';

let db: TestDb;
beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const priv = async (table: string, p: string) =>
  Number(
    (await db.superPool.query(`SELECT has_table_privilege('ps_system', $1, $2)::int AS ok`, [table, p])).rows[0]?.ok,
  ) === 1;

describe('H-1 ps_system is narrowed to the outbox (relay and schedulers only)', () => {
  const outboxes = ['tenancy.outbox_event', 'identity.outbox_event', 'receivables.outbox_event'];
  const business = [
    'tenancy.property',
    'tenancy.property_module',
    'tenancy.feature_flag',
    'tenancy.plan',
    'tenancy.property_template',
    'tenancy.inbox_event',
    'tenancy.idempotency_key',
    'identity.user',
    'identity.role_assignment',
    'identity.invitation',
    'identity.invitation_token',
    'identity.session',
    'identity.refresh_token',
    'identity.device',
    'identity.otp_challenge',
    'identity.platform_admin',
    'identity.inbox_event',
    'identity.idempotency_key',
    'audit.audit_log',
    'audit.audit_pii',
    'receivables.collecting_entity',
    'receivables.property_billing',
    'receivables.billable_account',
    'receivables.ledger_entry',
    'receivables.number_series',
    'receivables.advance_credit',
    'receivables.credit_application',
    'receivables.inbox_event',
    'receivables.idempotency_key',
  ];

  it('H-1: ps_system has exactly SELECT and UPDATE on every outbox_event table (no INSERT, no DELETE)', async () => {
    for (const t of outboxes) {
      expect(await priv(t, 'SELECT'), `${t} select`).toBe(true);
      expect(await priv(t, 'UPDATE'), `${t} update`).toBe(true);
      expect(await priv(t, 'INSERT'), `${t} insert`).toBe(false);
      expect(await priv(t, 'DELETE'), `${t} delete`).toBe(false);
    }
  });

  it.each(business)('H-1: ps_system has NO privilege on %s (permission denied)', async (t) => {
    for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) expect(await priv(t, p), `${t} ${p}`).toBe(false);
    await expect(db.systemPool.query(`SELECT 1 FROM ${t} LIMIT 1`)).rejects.toMatchObject({ code: '42501' });
  });

  it('H-1/ADR-0006: on tenancy.tenant ps_system has SELECT on (id, status) only (0024 scheduler directory), no other column and no DML', async () => {
    for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
      expect(await priv('tenancy.tenant', p), `table ${p}`).toBe(false);
    const col = async (c: string, p: string) =>
      Number(
        (
          await db.superPool.query(`SELECT has_column_privilege('ps_system', 'tenancy.tenant', $1, $2)::int AS ok`, [
            c,
            p,
          ])
        ).rows[0]?.ok,
      ) === 1;
    expect(await col('id', 'SELECT')).toBe(true);
    expect(await col('status', 'SELECT')).toBe(true);
    for (const c of [
      'legal_name',
      'billing_contact',
      'support_email',
      'support_phone',
      'tax_number',
      'settings',
      'plan_id',
    ])
      expect(await col(c, 'SELECT'), c).toBe(false);
    await expect(db.systemPool.query('SELECT id, status FROM tenancy.tenant LIMIT 1')).resolves.toBeDefined();
    await expect(db.systemPool.query('SELECT 1 FROM tenancy.tenant LIMIT 1')).resolves.toBeDefined();
    await expect(db.systemPool.query('SELECT legal_name FROM tenancy.tenant LIMIT 1')).rejects.toMatchObject({
      code: '42501',
    });
    await expect(db.systemPool.query('SELECT * FROM tenancy.tenant LIMIT 1')).rejects.toMatchObject({ code: '42501' });
    await expect(db.systemPool.query("UPDATE tenancy.tenant SET status = 'suspended'")).rejects.toMatchObject({
      code: '42501',
    });
  });

  it('H-1: queries on business tables fail with "permission denied" even though ps_system bypasses RLS', async () => {
    await expect(db.systemPool.query('SELECT count(*) FROM tenancy.property')).rejects.toThrow(/permission denied/);
    await expect(db.systemPool.query('SELECT count(*) FROM identity."user"')).rejects.toThrow(/permission denied/);
    await expect(db.systemPool.query("UPDATE identity.role_assignment SET status = 'revoked'")).rejects.toThrow(
      /permission denied/,
    );
    await expect(db.systemPool.query('DELETE FROM audit.audit_log')).rejects.toThrow(/permission denied/);
    await expect(db.systemPool.query('TRUNCATE tenancy.property CASCADE')).rejects.toThrow(/permission denied/);
  });

  it('H-1: ps_system can read and mark outbox rows across tenants (its one job) but not insert or delete them', async () => {
    const t1 = '0193a1c2-7b4e-7c1d-9f00-0000000000a1';
    const t2 = '0193a1c2-7b4e-7c1d-9f00-0000000000b2';
    for (const [i, t] of [t1, t2].entries()) {
      await db.superPool.query(
        `INSERT INTO tenancy.outbox_event (id, tenant_id, type, aggregate_id, payload, occurred_at) VALUES ($1, $2, 'x.y.z.v1', $2, '{}', now())`,
        [`0193a1c2-7b4e-7c1d-9f00-00000000010${i}`, t],
      );
    }
    const seen = await db.systemPool.query('SELECT tenant_id FROM tenancy.outbox_event ORDER BY tenant_id');
    expect(seen.rows.map((r) => r.tenant_id)).toEqual([t1, t2]);
    const upd = await db.systemPool.query(
      `UPDATE tenancy.outbox_event SET published_at = now() WHERE published_at IS NULL`,
    );
    expect(upd.rowCount).toBe(2);
    await expect(
      db.systemPool.query(
        `INSERT INTO tenancy.outbox_event (id, tenant_id, type, aggregate_id, payload, occurred_at) VALUES (gen_random_uuid(), $1, 'a.b.c.v1', $1, '{}', now())`,
        [t1],
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(db.systemPool.query('DELETE FROM tenancy.outbox_event')).rejects.toMatchObject({ code: '42501' });
  });

  it('H-1/H-3: ps_system may INSERT and UPDATE platform.dead_letter but not DELETE it, and ps_app has no access at all', async () => {
    expect(await priv('platform.dead_letter', 'INSERT')).toBe(true);
    expect(await priv('platform.dead_letter', 'UPDATE')).toBe(true);
    expect(await priv('platform.dead_letter', 'DELETE')).toBe(false);
    await expect(db.appPool.query('SELECT * FROM platform.dead_letter')).rejects.toMatchObject({ code: '42501' });
    await expect(
      db.appPool.query(
        `INSERT INTO platform.dead_letter (id, queue, job_id, job_name, payload, error, attempts) VALUES (gen_random_uuid(), 'q', 'j', 'n', '{}', 'e', 1)`,
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('H-1: ps_system may run audit.ensure_partitions (maintenance) but ps_app may not; new schemas stay closed to ps_system by default', async () => {
    const ok = await db.systemPool.query('SELECT audit.ensure_partitions(3) AS n');
    expect(Number(ok.rows[0].n)).toBe(0); // already created by the migration
    await expect(db.appPool.query('SELECT audit.ensure_partitions(3)')).rejects.toMatchObject({ code: '42501' });
    // Default privileges no longer hand ps_system DML on future tables (checked via the catalogue).
    const defaults = await db.superPool.query(
      `SELECT a.defaclacl::text AS acl FROM pg_default_acl a JOIN pg_roles r ON r.oid = a.defaclrole WHERE r.rolname = 'ps_migrator' AND a.defaclobjtype = 'r'`,
    );
    for (const r of defaults.rows) expect(r.acl as string).not.toContain('ps_system=');
  });

  it('H-1: ps_system cannot set a tenant context to impersonate the app role: it has no ps_app membership', async () => {
    const m = await db.superPool.query(
      `SELECT count(*)::int AS n FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = 'ps_system'`,
    );
    expect(m.rows[0].n).toBe(0);
    await expect(db.systemPool.query('SET ROLE ps_app')).rejects.toMatchObject({ code: '42501' });
  });
});
