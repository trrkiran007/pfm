import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ReceivablesBankVault } from '../src/bank-vault';
import { startDb, type TestDb } from './support/db';
import { BANK, makeWorld, RECEIVABLES_KEY, value } from './support/world';

/** D2 / ADR-0014 pattern: collecting_entity.kek_version is written with a seal and honoured when it is opened. */
let db: TestDb;
beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const AT = '2026-11-22T15:00:00';
const V2 = Buffer.alloc(32, 21);
const rotated = () => new ReceivablesBankVault(V2, 2, new Map([[1, RECEIVABLES_KEY]]));
const storedVersion = async (id: string) =>
  (await db.superPool.query(`SELECT kek_version FROM receivables.collecting_entity WHERE id = $1`, [id])).rows[0]
    ?.kek_version;

describe('RWA-01 / ADR-0014 the version of the receivables key', () => {
  it('RWA-01: the column is NOT NULL, 1 or more', async () => {
    const { rows } = await db.superPool.query(
      `SELECT data_type, is_nullable FROM information_schema.columns
        WHERE table_schema = 'receivables' AND table_name = 'collecting_entity' AND column_name = 'kek_version'`,
    );
    expect(rows).toEqual([{ data_type: 'integer', is_nullable: 'NO' }]);
    const w = makeWorld(db, AT);
    const id = value(await w.create(w.property())).body.id;
    await expect(
      db.superPool.query(`UPDATE receivables.collecting_entity SET kek_version = 0 WHERE id = $1`, [id]),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('RWA-01: a create writes the version of the key that sealed it', async () => {
    const old = makeWorld(db, AT);
    expect(await storedVersion(value(await old.create(old.property())).body.id)).toBe(1);
    const current = makeWorld(db, AT, { bank: rotated() });
    expect(await storedVersion(value(await current.create(current.property())).body.id)).toBe(2);
  });

  it('RWA-01: an open uses the stored version, and an edit of the bank re-seals under the current one', async () => {
    const w = makeWorld(db, AT);
    const p = w.property();
    const id = value(await w.create(p)).body.id;
    // The same database after a rotation: version 2 seals, version 1 still opens what it sealed.
    const scope = { tenantId: w.tenant, propertyId: p };
    const vault = rotated();
    const before = await w.deps.uow.run(scope, (tx) => tx.entities.get(id));
    expect(await vault.open(before!.sealed, id)).toEqual(BANK);

    const changed = { ...BANK, bankName: 'Synthetic Test Bank Two' };
    const next = { ...before!, sealed: await vault.seal(changed, id), version: 2 };
    expect(await w.deps.uow.run(scope, (tx) => tx.entities.update(next, 1))).toBe(true);
    expect(await storedVersion(id)).toBe(2);
    const after = await w.deps.uow.run(scope, (tx) => tx.entities.get(id));
    expect(await vault.open(after!.sealed, id)).toEqual(changed);
  });

  it('RWA-01: a version that is not configured, or was altered in the row, does not open', async () => {
    const w = makeWorld(db, AT);
    const p = w.property();
    const id = value(await w.create(p)).body.id;
    const scope = { tenantId: w.tenant, propertyId: p };
    await db.superPool.query(`UPDATE receivables.collecting_entity SET kek_version = 2 WHERE id = $1`, [id]);
    const row = await w.deps.uow.run(scope, (tx) => tx.entities.get(id));
    await expect(new ReceivablesBankVault(RECEIVABLES_KEY).open(row!.sealed, id)).rejects.toThrow(/version 2/);
    // Even with the same bytes configured as version 2, the version is authenticated.
    await expect(new ReceivablesBankVault(RECEIVABLES_KEY, 2).open(row!.sealed, id)).rejects.toThrow();
  });

  it('ADR-0007 / OQ-85: a stored response opens after a rotation, so a replay returns the first result', async () => {
    const w = makeWorld(db, AT);
    const p = w.property();
    const idempotency = { key: `rotation-${p}`, requestHash: 'rotation' };
    const first = value(await w.create(p, { idempotency })).body;
    const { rows } = await db.superPool.query(
      `SELECT response->'sealedBank'->'kekVersion' AS v FROM receivables.idempotency_key WHERE tenant_id = $1`,
      [w.tenant],
    );
    expect(rows).toEqual([{ v: 1 }]);
    const { CollectingEntityService } = await import('@propsquare/application-receivables');
    const replay = await new CollectingEntityService({ ...w.deps, bank: rotated() }).create(
      w.admin,
      p,
      { legalName: 'Synthetic Maintenance Trust', taxRegistration: null, bank: BANK, idempotency },
      w.meta,
    );
    expect(value(replay).body).toEqual(first);
  });
});
