import { UuidV7Generator } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ReceivablesBankVault } from '../src/bank-vault';
import { startDb, type TestDb } from './support/db';
import { makeWorld, RECEIVABLES_KEY, registration, value, type TestWorld } from './support/world';

/**
 * A3 / OQ-83: the service re-chooses only a prefix that it chose itself. Each attempt seals the bank details once, so
 * the number of seals is the number of attempts.
 */
let db: TestDb;
const ids = new UuidV7Generator();
beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const AT = '2026-11-22T15:00:00';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Waits until the create is really blocked on the other writer's row, however loaded the machine is. */
async function untilBlocked(): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    const { rows } = await db.superPool.query(
      `SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%number_series%'`,
    );
    if (rows.length > 0) return;
    await sleep(20);
  }
  throw new Error('the create never waited on the other writer');
}

function countingWorld(): { w: TestWorld; attempts: () => number } {
  const vault = new ReceivablesBankVault(RECEIVABLES_KEY);
  let seals = 0;
  const w = makeWorld(db, AT, {
    bank: {
      seal: (details, entityId) => {
        seals += 1;
        return vault.seal(details, entityId);
      },
      open: (sealed, entityId) => vault.open(sealed, entityId),
    },
  });
  return { w, attempts: () => seals };
}

/** Another writer of the same registration and year that has written a prefix and commits while the create runs. */
async function writerHolding(w: TestWorld, tax: string, kind: 'invoice' | 'opening', prefix: string) {
  const client = await db.superPool.connect();
  const [entity, property] = [ids.next(), ids.next()];
  await client.query('BEGIN');
  await client.query(
    `INSERT INTO receivables.collecting_entity
       (id, tenant_id, property_id, legal_name, tax_registration, effective_from, account_last4, wrapped_dek, bank_sealed)
     VALUES ($1,$2,$3,'Other writer',$4,'2026-04-01','1234','\\x00','\\x00')`,
    [entity, w.tenant, property, tax],
  );
  await client.query(
    `INSERT INTO receivables.number_series
       (id, tenant_id, property_id, collecting_entity_id, series, financial_year, tax_registration, prefix)
     VALUES ($1,$2,$3,$4,$5,2026,$6,$7)`,
    [ids.next(), w.tenant, property, entity, kind, tax, prefix],
  );
  return async () => {
    await client.query('COMMIT');
    client.release();
  };
}

describe('OQ-83 the retry of a default prefix', () => {
  it('OQ-83: a typed prefix that clashes is 409 at once, even when the other prefix was a default', async () => {
    const { w, attempts } = countingWorld();
    const tax = registration();
    value(await w.create(w.property(), { taxRegistration: tax, invoicePrefix: 'AAA', openingPrefix: 'BBB' }));
    const before = attempts();
    const r = await w.create(w.property(), { taxRegistration: tax, openingPrefix: 'BBB' });
    expect(!r.ok && r.error).toMatchObject({ code: 'CONFLICT', details: [{ field: 'prefix' }] });
    expect(attempts() - before).toBeLessThanOrEqual(1);
  });

  it('OQ-83 @concurrency: a typed prefix that another writer takes during the create is 409 after one attempt', async () => {
    const { w, attempts } = countingWorld();
    const tax = registration();
    const commit = await writerHolding(w, tax, 'opening', 'TYP');
    const pending = w.create(w.property(), { taxRegistration: tax, openingPrefix: 'TYP' });
    await untilBlocked();
    await commit();
    const r = await pending;
    expect(!r.ok && r.error.code).toBe('CONFLICT');
    expect(attempts()).toBe(1);
  });

  it('OQ-83 @concurrency: a default that another writer takes during the create is re-chosen, beside a typed prefix', async () => {
    const { w, attempts } = countingWorld();
    const tax = registration();
    const commit = await writerHolding(w, tax, 'invoice', 'INV');
    const p = w.property();
    const pending = w.create(p, { taxRegistration: tax, openingPrefix: 'TYP' });
    await untilBlocked();
    await commit();
    value(await pending);
    expect(attempts()).toBe(2);
    expect((await w.stored(p)).map((r) => r.prefix)).toEqual(['INV2', 'TYP']);
  });

  it('OQ-83 @concurrency: two properties racing for the defaults both succeed with different prefixes', async () => {
    const { w } = countingWorld();
    const tax = registration();
    const [p, q] = [w.property(), w.property()];
    const results = await Promise.all([w.create(p, { taxRegistration: tax }), w.create(q, { taxRegistration: tax })]);
    results.forEach(value);
    const held = [...(await w.stored(p)), ...(await w.stored(q))].map((r) => r.prefix).sort();
    expect(held).toEqual(['INV', 'INV2', 'OPN', 'OPN2']);
  });

  it('OQ-83 @concurrency: two properties racing for one typed prefix: one is created, the other is 409 after one attempt', async () => {
    const { w, attempts } = countingWorld();
    const tax = registration();
    const results = await Promise.all([
      w.create(w.property(), { taxRegistration: tax, openingPrefix: 'ONE' }),
      w.create(w.property(), { taxRegistration: tax, openingPrefix: 'ONE' }),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.flatMap((r) => (r.ok ? [] : [r.error.code]))).toEqual(['CONFLICT']);
    // At most one re-choice of the defaulted invoice prefix, never a retry of the typed one.
    expect(attempts()).toBeLessThanOrEqual(3);
  });
});
