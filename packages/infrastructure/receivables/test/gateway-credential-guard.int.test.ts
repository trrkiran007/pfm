import { UuidV7Generator, withTenantTransaction, type PoolClient } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgGatewayCredentialRepository } from '../src/payment-repositories';
import { startDb, type TestDb } from './support/db';

/**
 * I5 slice 1 review m4 (PAY-08, BR-PAY-09, BR-MNY-03, migration 0048): the runtime role may update only the columns a
 * replacement writes (status, replaced_by, updated_at, updated_by, version), and a trigger refuses, for every role, a
 * replaced credential going live again and any change of the sealed secrets or the key id. The replacement flow of the
 * repository still works. Synthetic bytes and ids only (OQ-101).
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
     VALUES ($1,$2,$3,'Entity','2024-04-01','1234','\\x00','\\x00')`,
    [s.entity, s.tenant, s.property],
  );
  return s;
}

const repo = (client: PoolClient, s: Scope) => new PgGatewayCredentialRepository(client, s.tenant, s.property, null);

const sealedRow = (id: string, s: Scope) => ({
  id,
  collectingEntityId: s.entity,
  provider: 'razorpay' as const,
  keyId: `rzp_test_GUARD${id.slice(-4)}`,
  kekVersion: 1,
  wrappedDek: new Uint8Array([1, 2, 3]),
  keySecretSealed: new Uint8Array([4, 5, 6]),
  webhookSecretSealed: new Uint8Array([7, 8, 9]),
});

/** A live credential written by the runtime role through the repository. */
async function live(s: Scope): Promise<string> {
  const id = ids.next();
  await withTenantTransaction(db.appPool, { tenantId: s.tenant, propertyId: s.property }, ({ client }) =>
    repo(client, s).insertLive(sealedRow(id, s)),
  );
  return id;
}

/** The replacement flow of the application: mark the live one replaced, insert the new one, in one transaction. */
async function replace(s: Scope, previous: string): Promise<{ id: string; marked: boolean }> {
  const id = ids.next();
  return withTenantTransaction(db.appPool, { tenantId: s.tenant, propertyId: s.property }, async ({ client }) => {
    const r = repo(client, s);
    const before = await r.get(previous);
    const marked = await r.markReplaced(previous, id, before!.version);
    await r.insertLive(sealedRow(id, s));
    return { id, marked };
  });
}

const asApp = (s: Scope, text: string, params: unknown[]) =>
  withTenantTransaction(db.appPool, { tenantId: s.tenant, propertyId: s.property }, ({ client }) =>
    client.query(text, params),
  );

describe('PAY-08 / review m4 the replacement flow still works under the column grants and the guard', () => {
  it('PAY-08: a replacement marks the old credential replaced, names its successor and leaves one live credential', async () => {
    const s = await scope();
    const first = await live(s);
    const second = await replace(s, first);
    expect(second.marked).toBe(true);
    const { rows } = await db.superPool.query<{
      id: string;
      status: string;
      replaced_by: string | null;
      version: number;
    }>(`SELECT id, status, replaced_by, version FROM receivables.gateway_credential WHERE tenant_id = $1 ORDER BY id`, [
      s.tenant,
    ]);
    expect(rows).toEqual([
      { id: first, status: 'replaced', replaced_by: second.id, version: 2 },
      { id: second.id, status: 'live', replaced_by: null, version: 1 },
    ]);
    const third = await replace(s, second.id);
    expect(third.marked).toBe(true);
  });
});

describe('BR-PAY-09 / review m4 the runtime role cannot update the sealed columns or the key id (column grants)', () => {
  it.each([
    ['key_id', `'rzp_test_FORGED0001'`],
    ['key_secret_sealed', `'\\x0a0b'::bytea`],
    ['webhook_secret_sealed', `'\\x0a0b'::bytea`],
    ['wrapped_dek', `'\\x0a0b'::bytea`],
    ['kek_version', '2'],
    ['collecting_entity_id', 'collecting_entity_id'],
    ['provider', 'provider'],
  ])('BR-PAY-09: ps_app updating %s is refused (permission denied) and nothing changes', async (column, value) => {
    const s = await scope();
    const id = await live(s);
    const before = await db.superPool.query(`SELECT * FROM receivables.gateway_credential WHERE id = $1`, [id]);
    await expect(
      asApp(s, `UPDATE receivables.gateway_credential SET ${column} = ${value} WHERE id = $1`, [id]),
    ).rejects.toMatchObject({ code: '42501' });
    const after = await db.superPool.query(`SELECT * FROM receivables.gateway_credential WHERE id = $1`, [id]);
    expect(after.rows).toEqual(before.rows);
  });
});

describe('BR-MNY-03 / review m4 the guard trigger refuses, for every role', () => {
  it.each([
    ['key_id', `'rzp_test_FORGED0002'`],
    ['key_secret_sealed', `'\\x0c0d'::bytea`],
    ['webhook_secret_sealed', `'\\x0c0d'::bytea`],
  ])('BR-PAY-09: changing %s is refused even for the owner (check_violation)', async (column, value) => {
    const s = await scope();
    const id = await live(s);
    await expect(
      db.superPool.query(`UPDATE receivables.gateway_credential SET ${column} = ${value} WHERE id = $1`, [id]),
    ).rejects.toMatchObject({ code: '23514', message: expect.stringContaining('gateway_credential') });
  });

  it('PAY-08: a replaced credential never goes live again, through the runtime role (check_violation)', async () => {
    const s = await scope();
    const first = await live(s);
    const second = await replace(s, first);
    // The guard runs before the row is written, so it refuses before the live-only index or the shape check could.
    await expect(
      asApp(
        s,
        `UPDATE receivables.gateway_credential SET status = 'live', replaced_by = NULL, version = version + 1 WHERE id = $1`,
        [first],
      ),
    ).rejects.toMatchObject({ code: '23514', message: expect.stringContaining('replaced') });
    const { rows } = await db.superPool.query<{ status: string }>(
      `SELECT status FROM receivables.gateway_credential WHERE id = $1`,
      [first],
    );
    expect(rows[0]?.status).toBe('replaced');
    expect(second.marked).toBe(true);
  });

  it('PAY-08: a replaced credential never goes live again, even for the owner (check_violation)', async () => {
    const s = await scope();
    const first = await live(s);
    await replace(s, first);
    await expect(
      db.superPool.query(
        `UPDATE receivables.gateway_credential SET status = 'live', replaced_by = NULL WHERE id = $1`,
        [first],
      ),
    ).rejects.toMatchObject({ code: '23514', message: expect.stringContaining('replaced') });
  });

  it('PAY-08: the runtime role may still touch updated_at and version of a live credential (allowed columns)', async () => {
    const s = await scope();
    const id = await live(s);
    const r = await asApp(
      s,
      `UPDATE receivables.gateway_credential SET updated_at = now(), version = version + 1 WHERE id = $1`,
      [id],
    );
    expect(r.rowCount).toBe(1);
  });
});
