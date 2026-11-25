import type { CollectingEntityRow, NumberSeriesRow } from '@propsquare/application-receivables';
import { UuidV7Generator, withRequestTransaction, withTenantTransaction } from '@propsquare/platform';
import type { LocalDate } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { allocateSeriesNumber } from '../src/allocation';
import { DrizzleEntityRepository, DrizzleNumberSeriesRepository } from '../src/repositories';
import { startDb, type TestDb } from './support/db';
import { makeWorld, value } from './support/world';

/**
 * Every repository write is read back from PostgreSQL (the counterpart of application testing.test.ts), and every
 * property-scoped statement filters by itself: the scope tests run as the superuser, where RLS does not help.
 */
let db: TestDb;
const ids = new UuidV7Generator();
beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

async function seeded() {
  const w = makeWorld(db, '2026-11-22T15:00:00');
  const property = w.property();
  const entityId = value(await w.create(property)).body.id;
  const scope = { tenantId: w.tenant, propertyId: property, userId: w.admin.userId };
  const [entity, series] = await w.deps.uow.run(scope, async (tx) => [
    (await tx.entities.get(entityId)) as CollectingEntityRow,
    (await tx.series.forEntity(entityId)).find((r) => r.series === 'invoice') as NumberSeriesRow,
  ]);
  return { w, property, scope, entity: entity!, series: series! };
}

describe('ADR-0004 the repositories persist what their ports promise', () => {
  it('RWA-01: every field an entity update takes is read back', async () => {
    const { w, scope, entity } = await seeded();
    const changed: CollectingEntityRow = {
      ...entity,
      legalName: 'Synthetic Renamed Trust',
      taxRegistration: '37SYNTH9999S1Z5',
      effectiveFrom: '2025-05-01' as LocalDate,
      effectiveTo: '2027-01-01' as LocalDate,
      cancelledAt: new Date('2026-11-22T10:00:00Z'),
      accountLast4: '4321',
      sealed: { ...entity.sealed, wrappedDek: Uint8Array.of(1, 2), sealed: Uint8Array.of(3, 4) },
      version: 2,
    };
    expect(await w.deps.uow.run(scope, (tx) => tx.entities.update(changed, 1))).toBe(true);
    expect(await w.deps.uow.run(scope, (tx) => tx.entities.get(entity.id))).toEqual(changed);
  });

  it('ADM-04: every field a series update takes is read back', async () => {
    const { w, scope, series } = await seeded();
    const changed = { ...series, prefix: 'ZZ', nextNumber: 5, financialYear: 2031, version: 2 };
    expect(await w.deps.uow.run(scope, (tx) => tx.series.update(changed, 1))).toBe(true);
    expect(await w.deps.uow.run(scope, (tx) => tx.series.get(series.id))).toEqual(changed);
  });

  it('OQ-69: a retired series is neither listed nor found, and cannot be updated', async () => {
    const { w, scope, series } = await seeded();
    await db.superPool.query(`UPDATE receivables.number_series SET retired_at = now() WHERE id = $1`, [series.id]);
    await w.deps.uow.run(scope, async (tx) => {
      expect((await tx.series.listForProperty()).map((r) => r.series)).toEqual(['opening']);
      expect(await tx.series.get(series.id)).toBeNull();
      expect(await tx.series.update({ ...series, nextNumber: 7, version: 2 }, 1)).toBe(false);
    });
  });

  it('OQ-01: one series per entity, kind and year: a second is 409 CONFLICT on financialYear', async () => {
    const { w, scope, series } = await seeded();
    const second = { ...series, id: ids.next(), prefix: 'ZZ' };
    await expect(w.deps.uow.run(scope, (tx) => tx.series.insert([second]))).rejects.toMatchObject({
      error: { code: 'CONFLICT', details: [{ field: 'financialYear' }] },
    });
  });

  it('OQ-69: a taken prefix is 409 CONFLICT on prefix', async () => {
    const { w, scope, series } = await seeded();
    const second = { ...series, id: ids.next(), series: 'opening' as const, financialYear: 2027 };
    await w.deps.uow.run(scope, (tx) => tx.series.insert([second]));
    const third = { ...second, id: ids.next(), series: 'invoice' as const };
    await expect(w.deps.uow.run(scope, (tx) => tx.series.insert([third]))).rejects.toMatchObject({
      error: { code: 'CONFLICT', details: [{ field: 'prefix' }] },
    });
  });

  it('OQ-67: overlapping live periods are 409 ENTITY_CHANGE_PENDING', async () => {
    const { w, scope, entity } = await seeded();
    await expect(
      w.deps.uow.run(scope, (tx) => tx.entities.insert({ ...entity, id: ids.next() })),
    ).rejects.toMatchObject({ error: { code: 'ENTITY_CHANGE_PENDING' } });
  });

  it('@isolation BR-ACC-01: writes and lookups filter by the property themselves', async () => {
    const { w, entity, series } = await seeded();
    await db.superPool.query(`UPDATE receivables.number_series SET first_used_at = now() WHERE id = $1`, [series.id]);
    const elsewhere = ids.next();
    await withTenantTransaction(db.superPool, { tenantId: w.tenant }, async (tx) => {
      const entities = new DrizzleEntityRepository(tx.db, w.tenant, elsewhere);
      const numbers = new DrizzleNumberSeriesRepository(tx.db, w.tenant, elsewhere);
      expect(await entities.usedIds([entity.id])).toEqual(new Set());
      expect(await entities.update({ ...entity, legalName: 'Moved', version: 2 }, 1)).toBe(false);
      expect(await numbers.update({ ...series, prefix: 'MV', version: 2 }, 1)).toBe(false);
    });
  });

  it('CLAUDE.md section 6: taking a number records who took it in updated_by', async () => {
    const { w, property, series } = await seeded();
    const poster = ids.next();
    await withRequestTransaction(
      db.appPool,
      { tenantId: w.tenant, propertyId: property, userId: poster },
      ({ client }) =>
        allocateSeriesNumber(client, {
          tenantId: w.tenant,
          propertyId: property,
          seriesId: series.id,
          now: new Date(),
        }),
    );
    const { rows } = await db.superPool.query(`SELECT updated_by FROM receivables.number_series WHERE id = $1`, [
      series.id,
    ]);
    expect(rows).toEqual([{ updated_by: poster }]);
  });
});
