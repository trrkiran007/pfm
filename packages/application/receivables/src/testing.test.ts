import { describe, expect, it } from 'vitest';
import type { LocalDate } from '@propsquare/shared-kernel';
import { FakeReceivables, META, NOW, OTHER_PROPERTY, PROPERTY, TENANT } from './testing';
import type { NumberSeriesRow } from './ports';

/**
 * The fakes behave as the PostgreSQL adapters do (repositories.int.test.ts proves the same facts on the database), so
 * an application test cannot pass on behaviour that production does not have.
 */
const scope = { tenantId: TENANT, propertyId: PROPERTY };
const seeded = () => {
  const fake = new FakeReceivables();
  const entity = fake.seedEntity({ from: '2024-04-01' as LocalDate });
  return { fake, entity, invoice: fake.state.series[0] as NumberSeriesRow };
};

describe('ADR-0004 the receivables fakes match their PostgreSQL adapters', () => {
  it('BR-ACC-01: a unit of work of another property sees no row of this one', async () => {
    const { fake, entity, invoice } = seeded();
    await fake.uow.run({ tenantId: TENANT, propertyId: OTHER_PROPERTY }, async (tx) => {
      expect(await tx.entities.listForProperty()).toEqual([]);
      expect(await tx.entities.get(entity.id)).toBeNull();
      expect(await tx.series.forEntity(entity.id)).toEqual([]);
      expect(await tx.series.get(invoice.id)).toBeNull();
      expect(await tx.series.anyUsedInProperty()).toBe(false);
    });
  });

  it('OQ-69: a retired series is neither listed nor found, and cannot be updated', async () => {
    const { fake, invoice } = seeded();
    fake.state.series = fake.state.series.map((r) => (r.id === invoice.id ? { ...r, retiredAt: NOW } : r));
    await fake.uow.run(scope, async (tx) => {
      expect((await tx.series.listForProperty()).map((r) => r.series)).toEqual(['opening']);
      expect(await tx.series.get(invoice.id)).toBeNull();
      expect(await tx.series.update({ ...invoice, nextNumber: 7, version: 2 }, 1)).toBe(false);
    });
  });

  it('ADM-04: an update writes only prefix, next number, financial year and version', async () => {
    const { fake, invoice } = seeded();
    await fake.uow.run(scope, async (tx) => {
      const changed = { ...invoice, prefix: 'ZZ', nextNumber: 5, financialYear: 2027, version: 2 };
      await tx.series.update({ ...changed, firstUsedAt: NOW, taxRegistration: null }, 1);
    });
    expect(fake.state.series[0]).toEqual({
      ...invoice,
      prefix: 'ZZ',
      nextNumber: 5,
      financialYear: 2027,
      version: 2,
    });
  });

  it('OQ-01: one series per entity, kind and year: a second is 409 CONFLICT on financialYear', async () => {
    const { fake, invoice } = seeded();
    const second = { ...invoice, id: fake.ids.next(), prefix: 'ZZ' };
    await expect(fake.uow.run(scope, (tx) => tx.series.insert([second]))).rejects.toMatchObject({
      error: { code: 'CONFLICT', details: [{ field: 'financialYear' }] },
    });
  });

  it('OQ-69: a taken prefix is 409 CONFLICT on prefix', async () => {
    const { fake, invoice } = seeded();
    const second = { ...invoice, id: fake.ids.next(), collectingEntityId: fake.ids.next() };
    await expect(fake.uow.run(scope, (tx) => tx.series.insert([second]))).rejects.toMatchObject({
      error: { code: 'CONFLICT', details: [{ field: 'prefix' }] },
    });
  });

  it('OQ-67: overlapping live periods are 409 ENTITY_CHANGE_PENDING', async () => {
    const { fake, entity } = seeded();
    const second = { ...entity, id: fake.ids.next() };
    await expect(fake.uow.run(scope, (tx) => tx.entities.insert(second))).rejects.toMatchObject({
      error: { code: 'ENTITY_CHANGE_PENDING' },
    });
  });

  it('ADR-0007: a stored response is JSON, and a claim expires after the retention', async () => {
    const { fake } = seeded();
    const claim = { key: 'k', tenantId: TENANT, actorId: 'a', requestHash: 'h', now: NOW };
    await fake.uow.run(scope, async (tx) => {
      await tx.idempotency.claim(claim);
      await tx.idempotency.complete(claim, { status: 201, body: { at: NOW } });
    });
    expect((await fake.uow.storedIdempotency(scope, 'a', 'k'))?.response).toEqual({ at: NOW.toISOString() });
    const dayLater = new Date(NOW.getTime() + 24 * 60 * 60 * 1000);
    expect(
      await fake.uow.run(scope, (tx) => tx.idempotency.claim({ ...claim, requestHash: 'other', now: dayLater })),
    ).toEqual({ kind: 'proceed' });
  });

  it('RWA-01: a sealed value opens only for its own entity and key version', async () => {
    const { fake, entity } = seeded();
    await expect(fake.bank.open(entity.sealed, fake.ids.next())).rejects.toThrow();
    await expect(fake.bank.open({ ...entity.sealed, kekVersion: 2 }, entity.id)).rejects.toThrow();
  });

  it('ADR-0014: the audit entry keeps a protected field only as a reference', async () => {
    const { fake } = seeded();
    await fake.uow.run(scope, (tx) =>
      tx.audit.record({
        action: 'receivables.test.recorded',
        entityType: 'test',
        entityId: null,
        tenantId: TENANT,
        propertyId: PROPERTY,
        actorUserId: null,
        actorKind: 'system',
        meta: META,
        after: { secret: 'in the side-car', open: 1 },
        pii: { subjectId: TENANT, fields: ['secret'] },
      }),
    );
    expect(fake.state.audit.at(-1)?.after).toEqual({ secret: { $pii: 0 }, open: 1 });
  });
});
