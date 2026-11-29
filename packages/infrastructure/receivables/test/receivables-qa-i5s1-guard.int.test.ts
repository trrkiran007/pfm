import { UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgGatewayCredentialRepository } from '../src/payment-repositories';
import { startDb, type TestDb } from './support/db';

/**
 * QA probe, I5 slice 1 migration 0048 (PAY-08, BR-PAY-09, BR-MNY-03, NFR-08, review m4), adversarially, as the runtime role
 * ps_app inside its RLS context unless noted:
 * - the sealed columns, key id, scope columns and deleted_at are not updatable (42501), including through INSERT … ON CONFLICT
 *   DO UPDATE; DELETE and TRUNCATE are refused;
 * - a replaced credential never goes live again, whatever else the statement changes;
 * - a replaced credential's successor is fixed once named, and a credential never names itself as its successor (the chain a
 *   replaced credential's webhooks rely on, OQ-115);
 * - RLS: another tenant's or another property's context updates nothing;
 * - ps_system and ps_readonly cannot read the table at all;
 * - the owner may still re-wrap the data key (wrapped_dek, kek_version; ADR-0014 rotation), and the repository replacement
 *   flow works three times in a row.
 * Synthetic bytes and ids only (OQ-101).
 */
let db: TestDb;
const ids = new UuidV7Generator();

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

interface Scope {
  readonly tenant: string;
  readonly property: string;
  readonly entity: string;
}

async function scope(): Promise<Scope> {
  const s = { tenant: ids.next(), property: ids.next(), entity: ids.next() };
  await db.superPool.query(
    `INSERT INTO receivables.collecting_entity (id, tenant_id, property_id, legal_name, effective_from, account_last4,
       wrapped_dek, bank_sealed)
     VALUES ($1,$2,$3,'QA Entity','2024-04-01','4321','\\x00','\\x00')`,
    [s.entity, s.tenant, s.property],
  );
  return s;
}

const row = (id: string, s: Scope) => ({
  id,
  collectingEntityId: s.entity,
  provider: 'razorpay' as const,
  keyId: `rzp_test_QAG${id.slice(-6)}`,
  kekVersion: 1,
  wrappedDek: new Uint8Array([9, 8, 7]),
  keySecretSealed: new Uint8Array([6, 5, 4]),
  webhookSecretSealed: new Uint8Array([3, 2, 1]),
});

const inScope = <T>(
  s: Scope,
  fn: (
    repo: PgGatewayCredentialRepository,
    q: (t: string, p?: unknown[]) => Promise<{ rowCount: number | null }>,
  ) => Promise<T>,
) =>
  withTenantTransaction(db.appPool, { tenantId: s.tenant, propertyId: s.property }, ({ client }) =>
    fn(new PgGatewayCredentialRepository(client, s.tenant, s.property, null), (t, p = []) => client.query(t, p)),
  );

const asApp = (s: Scope, text: string, params: unknown[] = [], ctx?: { tenantId: string; propertyId: string | null }) =>
  withTenantTransaction(db.appPool, ctx ?? { tenantId: s.tenant, propertyId: s.property }, ({ client }) =>
    client.query(text, params),
  );

async function live(s: Scope): Promise<string> {
  const id = ids.next();
  await inScope(s, (r) => r.insertLive(row(id, s)));
  return id;
}

async function replace(s: Scope, previous: string): Promise<string> {
  const id = ids.next();
  await inScope(s, async (r) => {
    const before = await r.get(previous);
    expect(await r.markReplaced(previous, id, before!.version)).toBe(true);
    await r.insertLive(row(id, s));
  });
  return id;
}

const snapshot = async (id: string) =>
  (await db.superPool.query(`SELECT * FROM receivables.gateway_credential WHERE id = $1`, [id])).rows;

describe('BR-PAY-09 / review m4 QA probe: ps_app cannot reach the sealed or scope columns by any statement', () => {
  it.each([
    ['tenant_id', 'gen_random_uuid()'],
    ['property_id', 'gen_random_uuid()'],
    ['id', 'gen_random_uuid()'],
    ['deleted_at', 'now()'],
    ['created_at', 'now()'],
    ['created_by', 'gen_random_uuid()'],
  ])('BR-PAY-09: UPDATE of %s is 42501 and nothing changes', async (column, value) => {
    const s = await scope();
    const id = await live(s);
    const before = await snapshot(id);
    await expect(
      asApp(s, `UPDATE receivables.gateway_credential SET ${column} = ${value} WHERE id = $1`, [id]),
    ).rejects.toMatchObject({
      code: '42501',
    });
    expect(await snapshot(id)).toEqual(before);
  });

  it('BR-PAY-09: a key id or secret change smuggled with an allowed column in one statement is 42501', async () => {
    const s = await scope();
    const id = await live(s);
    const before = await snapshot(id);
    for (const extra of [
      `key_id = 'rzp_test_SMUGGLE1'`,
      `key_secret_sealed = '\\x00'::bytea`,
      `wrapped_dek = '\\x00'::bytea`,
    ])
      await expect(
        asApp(s, `UPDATE receivables.gateway_credential SET version = version + 1, ${extra} WHERE id = $1`, [id]),
        extra,
      ).rejects.toMatchObject({ code: '42501' });
    expect(await snapshot(id)).toEqual(before);
  });

  it('BR-PAY-09: INSERT … ON CONFLICT DO UPDATE cannot overwrite the sealed secrets or the key id (42501)', async () => {
    const s = await scope();
    const id = await live(s);
    const before = await snapshot(id);
    await expect(
      asApp(
        s,
        `INSERT INTO receivables.gateway_credential (id, tenant_id, property_id, collecting_entity_id, key_id, kek_version,
           wrapped_dek, key_secret_sealed, webhook_secret_sealed)
         VALUES ($1, $2, $3, $4, 'rzp_test_UPSERT01', 1, '\\x01', '\\x02', '\\x03')
         ON CONFLICT (id) DO UPDATE SET key_id = EXCLUDED.key_id, key_secret_sealed = EXCLUDED.key_secret_sealed`,
        [id, s.tenant, s.property, s.entity],
      ),
    ).rejects.toMatchObject({ code: '42501' });
    expect(await snapshot(id)).toEqual(before);
  });

  it('BR-ACC-04: DELETE and TRUNCATE by ps_app are refused (42501)', async () => {
    const s = await scope();
    const id = await live(s);
    await expect(asApp(s, `DELETE FROM receivables.gateway_credential WHERE id = $1`, [id])).rejects.toMatchObject({
      code: '42501',
    });
    await expect(asApp(s, `TRUNCATE receivables.gateway_credential`)).rejects.toMatchObject({ code: '42501' });
    expect(await snapshot(id)).toHaveLength(1);
  });
});

describe('PAY-08 / OQ-115 QA probe: the replacement chain is fixed once written', () => {
  it('PAY-08: replaced → live is refused even when replaced_by is cleared and the version bumped in the same statement', async () => {
    const s = await scope();
    const first = await live(s);
    await replace(s, first);
    await expect(
      asApp(
        s,
        `UPDATE receivables.gateway_credential SET status = 'live', replaced_by = NULL, version = version + 1,
           updated_at = now() WHERE id = $1`,
        [first],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    expect((await snapshot(first))[0]?.status).toBe('replaced');
  });

  it("OQ-115: a replaced credential's successor cannot be re-pointed to another credential", async () => {
    const s = await scope();
    const first = await live(s);
    const second = await replace(s, first);
    const third = await replace(s, second);
    const before = await snapshot(first);
    await expect(
      asApp(s, `UPDATE receivables.gateway_credential SET replaced_by = $2 WHERE id = $1`, [first, third]),
    ).rejects.toMatchObject({ code: '23514' });
    expect(await snapshot(first)).toEqual(before);
  });

  it('PAY-08: a credential can never name itself as its successor (no self-loop, the entity keeps its live credential)', async () => {
    const s = await scope();
    const id = await live(s);
    await expect(
      asApp(s, `UPDATE receivables.gateway_credential SET status = 'replaced', replaced_by = id WHERE id = $1`, [id]),
    ).rejects.toMatchObject({ code: '23514' });
    expect((await snapshot(id))[0]?.status).toBe('live');
  });

  it('PAY-08: marking a live credential replaced without naming a successor is refused (shape check, 23514)', async () => {
    const s = await scope();
    const id = await live(s);
    await expect(
      asApp(s, `UPDATE receivables.gateway_credential SET status = 'replaced' WHERE id = $1`, [id]),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('PAY-08: the repository replacement flow runs three times in a row; one live row, a linear chain', async () => {
    const s = await scope();
    let cur = await live(s);
    const chain = [cur];
    for (let i = 0; i < 3; i++) {
      cur = await replace(s, cur);
      chain.push(cur);
    }
    const { rows } = await db.superPool.query<{ id: string; status: string; replaced_by: string | null }>(
      `SELECT id::text, status, replaced_by::text AS replaced_by FROM receivables.gateway_credential
        WHERE collecting_entity_id = $1 ORDER BY id`,
      [s.entity],
    );
    expect(rows).toEqual(
      chain.map((id, i) => ({
        id,
        status: i === chain.length - 1 ? 'live' : 'replaced',
        replaced_by: chain[i + 1] ?? null,
      })),
    );
  });
});

describe('NFR-08 QA probe: RLS on gateway_credential for ps_app', () => {
  it("NFR-08: another tenant's context updates and reads none of this tenant's credentials", async () => {
    const s = await scope();
    const id = await live(s);
    const other = { tenantId: ids.next(), propertyId: null };
    const upd = await asApp(
      s,
      `UPDATE receivables.gateway_credential SET version = version + 1 WHERE id = $1`,
      [id],
      other,
    );
    expect(upd.rowCount).toBe(0);
    const sel = await asApp(s, `SELECT id FROM receivables.gateway_credential WHERE id = $1`, [id], other);
    expect(sel.rowCount).toBe(0);
  });

  it("NFR-08: another property's context of the same tenant updates and reads nothing", async () => {
    const s = await scope();
    const id = await live(s);
    const other = { tenantId: s.tenant, propertyId: ids.next() };
    const upd = await asApp(
      s,
      `UPDATE receivables.gateway_credential SET version = version + 1 WHERE id = $1`,
      [id],
      other,
    );
    expect(upd.rowCount).toBe(0);
    expect((await asApp(s, `SELECT id FROM receivables.gateway_credential`, [], other)).rowCount).toBe(0);
  });

  it('NFR-08: ps_app may not insert a credential for another tenant (RLS WITH CHECK)', async () => {
    const s = await scope();
    await expect(
      asApp(
        s,
        `INSERT INTO receivables.gateway_credential (id, tenant_id, property_id, collecting_entity_id, key_id, kek_version,
           wrapped_dek, key_secret_sealed, webhook_secret_sealed)
         VALUES ($1, $2, $3, $4, 'rzp_test_FOREIGN1', 1, '\\x01', '\\x02', '\\x03')`,
        [ids.next(), ids.next(), s.property, s.entity],
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('BR-PAY-09: ps_system and ps_readonly cannot read the table (42501)', async () => {
    const s = await scope();
    await live(s);
    await expect(db.systemPool.query(`SELECT id FROM receivables.gateway_credential LIMIT 1`)).rejects.toMatchObject({
      code: '42501',
    });
    const c = await db.superPool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE ps_readonly');
      await expect(c.query(`SELECT id FROM receivables.gateway_credential LIMIT 1`)).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      c.release();
    }
  });
});

describe('ADR-0014 QA probe: the owner may still re-wrap the data key', () => {
  it('ADR-0014: wrapped_dek and kek_version change for the owner (rotation), while the secrets stay fixed', async () => {
    const s = await scope();
    const id = await live(s);
    const r = await db.superPool.query(
      `UPDATE receivables.gateway_credential SET wrapped_dek = '\\x0a0b0c'::bytea, kek_version = 2 WHERE id = $1`,
      [id],
    );
    expect(r.rowCount).toBe(1);
    const after = (await snapshot(id))[0] as { kek_version: number; key_secret_sealed: Buffer };
    expect(after.kek_version).toBe(2);
    expect([...after.key_secret_sealed]).toEqual([6, 5, 4]);
  });
});
