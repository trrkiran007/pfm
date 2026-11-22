import type * as ReceivablesDomain from '@propsquare/domain-receivables';
import type { Actor, LocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it, vi } from 'vitest';
import { CollectingEntityService } from './collecting-entity-service';
import { NumberSeriesService } from './number-series-service';
import { BANK, FakeReceivables, META, OTHER_PROPERTY, PROPERTY, TENANT, fixedClock } from './testing';

// A property without a stored row follows the one stored default: here it is January, so a hard-coded April shows.
vi.mock('@propsquare/domain-receivables', async (original) => {
  const domain = await original<typeof ReceivablesDomain>();
  return {
    ...domain,
    DEFAULT_BILLING_SETTINGS: { ...domain.DEFAULT_BILLING_SETTINGS, financialYearStartMonth: 1 },
  };
});

const ADMIN: Actor = {
  userId: '0195f3a0-0000-7000-8000-0000000000a1',
  sessionId: '0195f3a0-0000-7000-8000-0000000000a2',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: PROPERTY,
  grants: [{ role: 'TENANT_ADMIN', tenantId: TENANT, propertyId: null }],
};
const FEBRUARY = fixedClock(new Date('2027-02-15T06:30:00Z'));

describe('CLAUDE.md 1.12 the default start month has one source, DEFAULT_BILLING_SETTINGS', () => {
  it('ADM-04 / OQ-68: a property without a row labels its series by the default start month', async () => {
    const fake = new FakeReceivables();
    fake.seedEntity({ from: '2024-04-01' as LocalDate });
    fake.state.settings = [];
    const r = await new NumberSeriesService(fake.deps()).list(ADMIN, PROPERTY, META);
    expect(r.ok && r.value.map((s) => s.financialYearLabel)).toEqual(['2026', '2026']);
  });

  it('ADM-04 / OQ-83: a default prefix is chosen for the year that the default start month gives', async () => {
    const fake = new FakeReceivables();
    const held = fake.seedEntity({ from: '2024-04-01' as LocalDate, tax: null });
    // Another property holds INV in 2027 only, the year of 15 February 2027 under a January start.
    fake.state.entities = [{ ...held, propertyId: OTHER_PROPERTY, effectiveTo: '2026-06-01' as LocalDate }];
    fake.state.series = fake.state.series.map((s) => ({ ...s, propertyId: OTHER_PROPERTY, financialYear: 2027 }));
    fake.state.settings = [];
    const r = await new CollectingEntityService({ ...fake.deps(), clock: FEBRUARY }).create(
      ADMIN,
      PROPERTY,
      { legalName: 'Synthetic Trust', bank: BANK, idempotency: { key: 'default-month-key', requestHash: 'h' } },
      META,
    );
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const own = fake.state.series.filter((s) => s.propertyId === PROPERTY);
    expect(own.map((s) => [s.financialYear, s.prefix])).toEqual([
      [2027, 'INV2'],
      [2027, 'OPN2'],
    ]);
  });
});
