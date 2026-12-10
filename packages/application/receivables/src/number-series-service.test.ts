import type { Actor, Grant, LocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { NumberSeriesService } from './number-series-service';
import { FakeReceivables, META, OTHER_PROPERTY, PROPERTY, TENANT } from './testing';

const actor = (role: Grant['role'], propertyId: string | null = PROPERTY): Actor => ({
  userId: '0195f3a0-0000-7000-8000-0000000000a1',
  sessionId: '0195f3a0-0000-7000-8000-0000000000a2',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: PROPERTY,
  grants: [{ role, tenantId: TENANT, propertyId }],
});
const ADMIN = actor('TENANT_ADMIN', null);
const ACCOUNTANT = actor('ACCOUNTANT');
const PM = actor('PROPERTY_MANAGER');
const AUDITOR = actor('AUDITOR');

const setup = () => {
  const fake = new FakeReceivables();
  return { fake, svc: new NumberSeriesService(fake.deps()) };
};

describe('ADM-04 number series list', () => {
  it('ADM-04: the list shows each series with its financial year label and prefix, and a read writes nothing', async () => {
    const { fake, svc } = setup();
    fake.seedEntity({ from: '2026-04-01' as LocalDate });
    const before = fake.state.writes;
    const r = await svc.list(AUDITOR, PROPERTY, META);
    expect(r.ok && r.value.map((s) => [s.series, s.prefix, s.financialYearLabel, s.nextNumber])).toEqual([
      ['invoice', 'INV', '2026-27', 1],
      ['opening', 'OPN', '2026-27', 1],
    ]);
    expect(fake.state.writes).toBe(before);
  });
});

describe('ADM-04 / OQ-69 change a series before its first use', () => {
  it('ADM-04: an accountant changes the prefix before the first use; the change is audited with before and after', async () => {
    const { fake, svc } = setup();
    fake.seedEntity({ from: '2026-04-01' as LocalDate });
    const id = fake.state.series[0]?.id ?? '';
    const r = await svc.update(ACCOUNTANT, PROPERTY, id, { prefix: 'gm' }, 1, META);
    expect(r.ok && r.value).toMatchObject({ prefix: 'GM', version: 2 });
    expect(fake.state.audit.at(-1)).toMatchObject({
      action: 'receivables.number_series.updated',
      before: { prefix: 'INV', nextNumber: 1 },
      after: { prefix: 'GM', nextNumber: 1 },
    });
  });

  it('OQ-68: before the first use a next number may be set, so the year can start at another number', async () => {
    const { fake, svc } = setup();
    fake.seedEntity({ from: '2026-04-01' as LocalDate });
    const id = fake.state.series[0]?.id ?? '';
    const r = await svc.update(ADMIN, PROPERTY, id, { nextNumber: 50 }, 1, META);
    expect(r.ok && r.value.nextNumber).toBe(50);
  });

  it('M1 (BR-MNY-05): the next number set before the first use is the configured start of the series (the gaps are counted from it)', async () => {
    const { fake, svc } = setup();
    fake.seedEntity({ from: '2026-04-01' as LocalDate });
    const id = fake.state.series[0]?.id ?? '';
    const r = await svc.update(ADMIN, PROPERTY, id, { nextNumber: 50 }, 1, META);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(fake.state.series[0]?.startNumber).toBe(50);
  });

  it('OQ-69: a prefix of five characters, or one with a slash, is VALIDATION_FAILED', async () => {
    const { fake, svc } = setup();
    fake.seedEntity({ from: '2026-04-01' as LocalDate });
    const id = fake.state.series[0]?.id ?? '';
    expect(!(await svc.update(ADMIN, PROPERTY, id, { prefix: 'ABCDE' }, 1, META)).ok).toBe(true);
    const slash = await svc.update(ADMIN, PROPERTY, id, { prefix: 'A/B' }, 1, META);
    expect(!slash.ok && slash.error.code).toBe('VALIDATION_FAILED');
  });

  it('OQ-69: a prefix already used by another series of the tenant under the same registration answers CONFLICT', async () => {
    const { fake, svc } = setup();
    fake.seedEntity({ from: '2026-04-01' as LocalDate, tax: '29ABCDE1234F1Z5' });
    const other = fake.seedEntity({ from: '2026-04-01' as LocalDate, tax: '29ABCDE1234F1Z5' });
    expect(other.id).toBeTruthy();
    // The second seeded entity repeats the default prefixes. Its invoice series first moves to a free prefix, then takes
    // the first entity's prefix, which the tenant-wide rule (OQ-69) refuses.
    const [first, , third] = fake.state.series;
    if (!first || !third) throw new Error('fixture');
    await svc.update(ADMIN, PROPERTY, third.id, { prefix: 'XYZ' }, third.version, META);
    const r = await svc.update(ADMIN, PROPERTY, third.id, { prefix: first.prefix }, 2, META);
    expect(!r.ok && r.error.code).toBe('CONFLICT');
  });

  it('ADM-04: a stale series version answers VERSION_CONFLICT and changes nothing', async () => {
    const { fake, svc } = setup();
    fake.seedEntity({ from: '2026-04-01' as LocalDate });
    const id = fake.state.series[0]?.id ?? '';
    const r = await svc.update(ADMIN, PROPERTY, id, { nextNumber: 9 }, 4, META);
    expect(!r.ok && r.error.code).toBe('VERSION_CONFLICT');
    expect(fake.state.series[0]?.nextNumber).toBe(1);
  });
});

describe('OQ-68 after the first use', () => {
  it('OQ-68: the prefix is locked once a number has been issued (NUMBER_SERIES_IN_USE), and nothing changes', async () => {
    const { fake, svc } = setup();
    fake.seedEntity({ from: '2026-04-01' as LocalDate, used: true });
    const id = fake.state.series[0]?.id ?? '';
    const r = await svc.update(ADMIN, PROPERTY, id, { prefix: 'NEW' }, 1, META);
    expect(!r.ok && r.error.code).toBe('NUMBER_SERIES_IN_USE');
    expect(fake.state.series[0]?.prefix).toBe('INV');
  });

  it('OQ-68: the next number is locked too once used', async () => {
    const { fake, svc } = setup();
    fake.seedEntity({ from: '2026-04-01' as LocalDate, used: true });
    const id = fake.state.series[0]?.id ?? '';
    const r = await svc.update(ADMIN, PROPERTY, id, { nextNumber: 20 }, 1, META);
    expect(!r.ok && r.error.code).toBe('NUMBER_SERIES_IN_USE');
  });

  it('OQ-68 / BR-MNY-05: an edit of a used series with a stale version (the first posting moved it) is NUMBER_SERIES_IN_USE, not VERSION_CONFLICT, and nothing changes', async () => {
    const { fake, svc } = setup();
    fake.seedEntity({ from: '2026-04-01' as LocalDate, used: true });
    const id = fake.state.series[0]?.id ?? '';
    const r = await svc.update(ADMIN, PROPERTY, id, { prefix: 'BILL' }, 4, META);
    expect(!r.ok && r.error.code).toBe('NUMBER_SERIES_IN_USE');
    expect(fake.state.series[0]?.prefix).toBe('INV');
  });
});

describe('OQ-73 / BR-ACC-01 / NFR-08 who may change a series', () => {
  it('OQ-73: a property manager reads the series but cannot change them (FORBIDDEN)', async () => {
    const { fake, svc } = setup();
    fake.seedEntity({ from: '2026-04-01' as LocalDate });
    const id = fake.state.series[0]?.id ?? '';
    expect((await svc.list(PM, PROPERTY, META)).ok).toBe(true);
    const r = await svc.update(PM, PROPERTY, id, { nextNumber: 3 }, 1, META);
    expect(!r.ok && r.error.code).toBe('FORBIDDEN');
  });

  it('@isolation NFR-08: a series of another property answers NOT_FOUND', async () => {
    const { fake, svc } = setup();
    fake.seedEntity({ from: '2026-04-01' as LocalDate });
    const id = fake.state.series[0]?.id ?? '';
    const r = await svc.update(actor('ACCOUNTANT', PROPERTY), OTHER_PROPERTY, id, { nextNumber: 3 }, 1, META);
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
  });
});

describe('OQ-84 opening the next financial year', () => {
  it('OQ-84: an accountant opens the next year with the same prefix, starting at number 1 and unused', async () => {
    const { fake, svc } = setup();
    fake.seedEntity({ from: '2024-04-01' as LocalDate, tax: null });
    const entity = fake.state.entities[0]!;
    const r = await svc.open(
      ACCOUNTANT,
      PROPERTY,
      { collectingEntityId: entity.id, series: 'invoice', financialYear: 2027 },
      { key: 'k-open-1', requestHash: 'h1' },
      META,
    );
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(fake.state.series.filter((s) => s.financialYear === 2027)).toMatchObject([
      { series: 'invoice', prefix: 'INV', nextNumber: 1, firstUsedAt: null },
    ]);
  });

  it('OQ-73: a property manager cannot open a year (FORBIDDEN)', async () => {
    const { fake, svc } = setup();
    const entity = fake.seedEntity({ from: '2024-04-01' as LocalDate });
    const r = await svc.open(
      PM,
      PROPERTY,
      { collectingEntityId: entity.id, series: 'invoice', financialYear: 2027 },
      { key: 'k-open-2', requestHash: 'h2' },
      META,
    );
    expect(!r.ok && r.error.code).toBe('FORBIDDEN');
  });
});
