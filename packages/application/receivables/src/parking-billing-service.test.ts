import type { Actor, Grant } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import type { ChargeHeadRow } from './ports';
import { ParkingBillingService } from './parking-billing-service';
import { FakeReceivables, META, PROPERTY, TENANT } from './testing';

/** I4 slice 9 (PRK-09, OQ-76): the parking charge of a property, one charge head and rate per allotted space per cycle. */
const actor = (role: Grant['role']): Actor => ({
  userId: '0195f3a0-0000-7000-8000-0000000000a1',
  sessionId: '0195f3a0-0000-7000-8000-0000000000a2',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: PROPERTY,
  grants: [{ role, tenantId: TENANT, propertyId: PROPERTY }],
});
const ACCOUNTANT = actor('ACCOUNTANT');
const FRONT_DESK = actor('FRONT_DESK');
const HEAD = '0195f3a0-0000-7000-8000-0000000000c9';

const head = (): ChargeHeadRow => ({
  id: HEAD,
  tenantId: TENANT,
  propertyId: PROPERTY,
  name: 'Parking',
  taxRateBp: 1800,
  hsnSac: '996511',
  ledgerCode: 'GL-PARK',
  allocationPriority: 3,
  version: 1,
  deletedAt: null,
});

const setup = () => {
  const fake = new FakeReceivables();
  fake.state.chargeHeads.push(head());
  return { fake, svc: new ParkingBillingService(fake.deps()) };
};

describe('PRK-09 parking charge terms', () => {
  it('PRK-09: a property with no saved terms reads nothing configured at version 1 and writes nothing', async () => {
    const { fake, svc } = setup();
    const r = await svc.get(ACCOUNTANT, PROPERTY, META);
    expect(r.ok && r.value).toEqual({ chargeHeadId: null, rateMinor: null, version: 1 });
    expect(fake.state.writes).toBe(0);
  });

  it('PRK-09 / OQ-76: with prk.billing off a change answers FEATURE_DISABLED and writes nothing', async () => {
    const { fake, svc } = setup();
    fake.flagsOff.add('prk.billing');
    const r = await svc.update(ACCOUNTANT, PROPERTY, { chargeHeadId: HEAD, rateMinor: 40000 }, 1, META);
    expect(!r.ok && r.error.code).toBe('FEATURE_DISABLED');
    expect(fake.state.writes).toBe(0);
  });

  it('PRK-09: an accountant stores the charge head and the rate per space per cycle; the change is audited with before and after', async () => {
    const { fake, svc } = setup();
    const r = await svc.update(ACCOUNTANT, PROPERTY, { chargeHeadId: HEAD, rateMinor: 40000 }, 1, META);
    expect(r.ok && r.value).toEqual({ chargeHeadId: HEAD, rateMinor: 40000, version: 2 });
    expect(fake.state.audit.at(-1)).toMatchObject({
      action: 'receivables.parking_billing.updated',
      before: { chargeHeadId: null, rateMinor: null },
      after: { chargeHeadId: HEAD, rateMinor: 40000 },
    });
  });

  it('PRK-09: a charge head that is not live in this property is VALIDATION_FAILED and nothing is stored', async () => {
    const { fake, svc } = setup();
    const r = await svc.update(
      ACCOUNTANT,
      PROPERTY,
      { chargeHeadId: '0195f3a0-0000-7000-8000-0000000000ca', rateMinor: 40000 },
      1,
      META,
    );
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    expect(fake.state.parking).toEqual([]);
  });

  it('PRK-09: a stale version is VERSION_CONFLICT and the stored terms do not change', async () => {
    const { fake, svc } = setup();
    await svc.update(ACCOUNTANT, PROPERTY, { chargeHeadId: HEAD, rateMinor: 40000 }, 1, META);
    const r = await svc.update(ACCOUNTANT, PROPERTY, { rateMinor: 50000 }, 1, META);
    expect(!r.ok && r.error.code).toBe('VERSION_CONFLICT');
    expect(fake.state.parking[0]?.rateMinor).toBe(40000n);
  });

  it('PRK-09: a rate outside zero to 2^53-1 paise, or not whole, is refused before anything is written', async () => {
    const { fake, svc } = setup();
    for (const rateMinor of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const r = await svc.update(ACCOUNTANT, PROPERTY, { chargeHeadId: HEAD, rateMinor }, 1, META);
      expect(!r.ok && r.error.code, String(rateMinor)).toBe('VALIDATION_FAILED');
    }
    expect(fake.state.writes).toBe(0);
  });

  it('PRK-09: the charge can be cleared again (null head and rate: nothing is billed separately until it is set)', async () => {
    const { fake, svc } = setup();
    await svc.update(ACCOUNTANT, PROPERTY, { chargeHeadId: HEAD, rateMinor: 40000 }, 1, META);
    const r = await svc.update(ACCOUNTANT, PROPERTY, { chargeHeadId: null, rateMinor: null }, 2, META);
    expect(r.ok && r.value).toEqual({ chargeHeadId: null, rateMinor: null, version: 3 });
    expect(fake.state.parking[0]?.chargeHeadId).toBeNull();
  });

  it('PRK-09: a front desk user cannot change the terms (FORBIDDEN) and cannot read them', async () => {
    const { svc } = setup();
    expect((await svc.update(FRONT_DESK, PROPERTY, { rateMinor: 1 }, 1, META)).ok).toBe(false);
    expect((await svc.get(FRONT_DESK, PROPERTY, META)).ok).toBe(false);
  });
});
