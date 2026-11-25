import { DEFAULT_BILLING_SETTINGS } from '@propsquare/domain-receivables';
import type { Actor, Grant, LocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { BillingSettingsService } from './billing-settings-service';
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
const FRONT_DESK = actor('FRONT_DESK');

const setup = () => {
  const fake = new FakeReceivables();
  return { fake, svc: new BillingSettingsService(fake.deps()) };
};

describe('D1 / ORG-07 an archived property is read-only for receivables', () => {
  it('D1: a change on an archived property is 422 PROPERTY_ARCHIVED and writes nothing; a read still answers', async () => {
    const { fake, svc } = setup();
    fake.archivedProperties.add(PROPERTY);
    const r = await svc.update(ACCOUNTANT, PROPERTY, { invoiceDay: 5 }, 1, META);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error.code).toBe('PROPERTY_ARCHIVED');
    expect(fake.state.writes).toBe(0);
    expect((await svc.get(PM, PROPERTY, META)).ok).toBe(true);
  });
});

describe('BIL-04 billing settings with BRD defaults as data', () => {
  it('BIL-04: a property without a settings row reads the defaults at version 1 and writes nothing', async () => {
    const { fake, svc } = setup();
    const r = await svc.get(PM, PROPERTY, META);
    expect(r.ok && r.value).toEqual({ ...DEFAULT_BILLING_SETTINGS, version: 1 });
    expect(fake.state.writes).toBe(0);
  });

  it('BIL-04 / OQ-73: an accountant changes the settings; the change is audited with before and after', async () => {
    const { fake, svc } = setup();
    const r = await svc.update(ACCOUNTANT, PROPERTY, { cycle: 'quarterly', invoiceDay: 5 }, 1, META);
    expect(r.ok && r.value).toMatchObject({ cycle: 'quarterly', invoiceDay: 5, dueOffsetDays: 15, version: 2 });
    expect(fake.state.audit.at(-1)).toMatchObject({
      action: 'receivables.billing_settings.updated',
      before: { cycle: 'monthly', invoiceDay: 1 },
      after: { cycle: 'quarterly', invoiceDay: 5 },
    });
  });

  it('BIL-04: the first change of a property without a row creates it and applies the patch', async () => {
    const { fake, svc } = setup();
    await svc.update(ADMIN, PROPERTY, { batchSize: 250 }, 1, META);
    expect(fake.state.settings).toHaveLength(1);
    expect(fake.state.settings[0]?.settings.batchSize).toBe(250);
  });

  it('BIL-04: a stale version answers VERSION_CONFLICT and changes nothing', async () => {
    const { fake, svc } = setup();
    const before = fake.state.writes;
    const r = await svc.update(ADMIN, PROPERTY, { cycle: 'yearly' }, 7, META);
    expect(!r.ok && r.error.code).toBe('VERSION_CONFLICT');
    expect(fake.state.writes).toBe(before);
  });

  it('BIL-04: an invalid value is VALIDATION_FAILED and nothing is written', async () => {
    const { fake, svc } = setup();
    const before = fake.state.writes;
    const r = await svc.update(ADMIN, PROPERTY, { invoiceDay: 40 }, 1, META);
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    expect(fake.state.writes).toBe(before);
  });

  it('OQ-73: a property manager reads the settings but cannot change them (FORBIDDEN)', async () => {
    const { svc } = setup();
    expect((await svc.get(PM, PROPERTY, META)).ok).toBe(true);
    const r = await svc.update(PM, PROPERTY, { batchSize: 10 }, 1, META);
    expect(!r.ok && r.error.code).toBe('FORBIDDEN');
  });

  it('OQ-73: a front desk user cannot read the settings (FORBIDDEN)', async () => {
    const { svc } = setup();
    const r = await svc.get(FRONT_DESK, PROPERTY, META);
    expect(!r.ok && r.error.code).toBe('FORBIDDEN');
  });
});

describe('ADM-04 / OQ-68 the financial year start locks after first use', () => {
  it('OQ-68: once any series has issued a number, a different start month answers NUMBER_SERIES_IN_USE and nothing changes', async () => {
    const { fake, svc } = setup();
    fake.seedEntity({ from: '2024-04-01' as LocalDate, used: true });
    const r = await svc.update(ADMIN, PROPERTY, { financialYearStartMonth: 1 }, 1, META);
    expect(!r.ok && r.error.code).toBe('NUMBER_SERIES_IN_USE');
    expect(fake.state.settings[0]?.settings.financialYearStartMonth).toBe(4);
  });

  it('ADM-04: before any use the start month may change', async () => {
    const { svc } = setup();
    const r = await svc.update(ADMIN, PROPERTY, { financialYearStartMonth: 1 }, 1, META);
    expect(r.ok && r.value.financialYearStartMonth).toBe(1);
  });

  it('OQ-68: after use, restating the stored start month is accepted', async () => {
    const { fake, svc } = setup();
    fake.seedEntity({ from: '2024-04-01' as LocalDate, used: true });
    const r = await svc.update(ADMIN, PROPERTY, { cycle: 'quarterly', financialYearStartMonth: 4 }, 1, META);
    expect(r.ok && r.value.cycle).toBe('quarterly');
  });
});

describe('M3 / OQ-68 the start month re-keys unused series', () => {
  it('M3: changing the start month re-keys each unused series to the year that the new start gives; used series keep their year', async () => {
    const { fake, svc } = setup();
    fake.seedEntity({ from: '2024-04-01' as LocalDate });
    const r = await svc.update(ADMIN, PROPERTY, { financialYearStartMonth: 12 }, 1, META);
    expect(r.ok).toBe(true);
    // Today is 22 November 2026: under a December start the year began on 1 December 2025.
    expect(fake.state.series.filter((s) => s.propertyId === PROPERTY).map((s) => s.financialYear)).toEqual([
      2025, 2025,
    ]);
  });
});

describe('BR-ACC-01 / NFR-08 / ORG-04 scope', () => {
  it('@isolation NFR-08: another property of the tenant answers NOT_FOUND and the attempt is recorded after the transaction', async () => {
    const { fake, svc } = setup();
    const r = await svc.get(actor('PROPERTY_MANAGER', PROPERTY), OTHER_PROPERTY, META);
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    expect(fake.denials).toHaveLength(1);
  });

  it('ORG-04: the billing module off answers MODULE_DISABLED for reads and writes', async () => {
    const { fake, svc } = setup();
    fake.moduleEnabled = false;
    expect(!(await svc.get(ADMIN, PROPERTY, META)).ok).toBe(true);
    const r = await svc.update(ADMIN, PROPERTY, { batchSize: 10 }, 1, META);
    expect(!r.ok && r.error.code).toBe('MODULE_DISABLED');
  });
});
