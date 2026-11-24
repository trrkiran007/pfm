import type { Actor, Grant, LocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { COLLECTING_ENTITY_CHANGED } from './events';
import { CollectingEntityService } from './collecting-entity-service';
import { BANK, FakeReceivables, META, NOW, OTHER_PROPERTY, OTHER_TENANT, PROPERTY, TENANT, TODAY } from './testing';

const actor = (role: Grant['role'], propertyId: string | null = PROPERTY, tenantId = TENANT): Actor => ({
  userId: '0195f3a0-0000-7000-8000-0000000000a1',
  sessionId: '0195f3a0-0000-7000-8000-0000000000a2',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: PROPERTY,
  grants: [{ role, tenantId, propertyId }],
});
const ADMIN = actor('TENANT_ADMIN', null);
const PM = actor('PROPERTY_MANAGER');
const ACCOUNTANT = actor('ACCOUNTANT');
const AUDITOR = actor('AUDITOR');
const FRONT_DESK = actor('FRONT_DESK');
const CONSUMER = actor('CONSUMER');

const input = (over: Record<string, unknown> = {}) => ({
  legalName: 'Green Meadows Maintenance Trust',
  taxRegistration: '29ABCDE1234F1Z5',
  bank: { ...BANK },
  idempotency: { key: 'k-create-1', requestHash: 'h1' },
  ...over,
});

const setup = () => {
  const fake = new FakeReceivables();
  return { fake, svc: new CollectingEntityService(fake.deps()) };
};

describe('RWA-01 create the first collecting entity', () => {
  it('RWA-01: the first entity is in force today with a masked bank, two default series and an audit and event without bank data', async () => {
    const { fake, svc } = setup();
    const r = await svc.create(ADMIN, PROPERTY, input(), META);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.replayed).toBe(false);
    expect(r.value.body).toMatchObject({
      legalName: 'Green Meadows Maintenance Trust',
      taxRegistration: '29ABCDE1234F1Z5',
      effectiveFrom: TODAY,
      status: 'in_force',
      bank: { accountNumberMasked: 'XXXXXXXX9012', ifsc: 'TEST0001234', bankName: 'Synthetic Test Bank' },
    });
    expect(fake.state.entities).toHaveLength(1);
    expect(fake.state.series.map((s) => [s.series, s.prefix, s.financialYear]).sort()).toEqual([
      ['invoice', 'INV', 2026],
      ['opening', 'OPN', 2026],
    ]);
    // The response body carries the masked view (IFSC and bank name are shown); the account number never appears.
    expect(JSON.stringify(r.value.body)).not.toContain('123456789012');
    const persisted = JSON.stringify([fake.state.audit, fake.state.outbox]);
    expect(persisted).not.toContain('123456789012');
    expect(persisted).not.toContain('TEST0001234');
    expect(fake.state.audit.map((a) => a.action)).toEqual(['receivables.collecting_entity.created']);
    expect(fake.state.outbox.map((e) => [e.type, e.payload])).toEqual([
      [
        COLLECTING_ENTITY_CHANGED,
        { collectingEntityId: fake.state.entities[0]?.id, change: 'created', effectiveFrom: TODAY, effectiveTo: null },
      ],
    ]);
  });

  it('RWA-01 / OQ-66: a back-dated first entity is accepted and its series are for the financial year of today', async () => {
    const { fake, svc } = setup();
    const r = await svc.create(ADMIN, PROPERTY, input({ effectiveFrom: '2024-04-01' }), META);
    expect(r.ok && r.value.body.effectiveFrom).toBe('2024-04-01');
    expect(fake.state.series.every((s) => s.financialYear === 2026)).toBe(true);
  });

  it('OQ-86: a create is refused with 409 CONFLICT while an entity exists and no replacesEntityId is named; nothing is written', async () => {
    const { fake, svc } = setup();
    fake.seedEntity({ from: '2024-04-01' as LocalDate });
    const before = fake.state.entities.length;
    const r = await svc.create(
      ADMIN,
      PROPERTY,
      input({ invoicePrefix: 'AA1', openingPrefix: 'AA2', idempotency: { key: 'k-again', requestHash: 'h2' } }),
      META,
    );
    expect(!r.ok && r.error.code).toBe('CONFLICT');
    expect(fake.state.entities.length).toBe(before);
  });

  it('M5 / OQ-69: an invoice prefix equal to the opening prefix is 409 CONFLICT and nothing is written', async () => {
    const { fake, svc } = setup();
    const r = await svc.create(ADMIN, PROPERTY, input({ invoicePrefix: 'ABC', openingPrefix: 'ABC' }), META);
    expect(!r.ok && r.error.code).toBe('CONFLICT');
    expect(fake.state.entities).toHaveLength(0);
  });

  it('OQ-83: with no prefix given, a second property of the tenant takes the first free default (INV2, OPN)', async () => {
    const { fake, svc } = setup();
    fake.state.series.push({
      id: '0195f3a0-0000-7000-8000-0000000000e1',
      tenantId: TENANT,
      propertyId: OTHER_PROPERTY,
      collectingEntityId: '0195f3a0-0000-7000-8000-0000000000e2',
      series: 'invoice',
      financialYear: 2026,
      taxRegistration: null,
      prefix: 'INV',
      nextNumber: 1,
      startNumber: 1,
      firstUsedAt: null,
      retiredAt: null,
      version: 1,
    });
    const r = await svc.create(ADMIN, PROPERTY, input({ taxRegistration: null }), META);
    expect(r.ok).toBe(true);
    expect(fake.state.series.filter((s) => s.propertyId === PROPERTY).map((s) => s.prefix)).toEqual(['INV2', 'OPN']);
  });

  it('OQ-86: a change names the replaced entity and its version; a stale version is 409 VERSION_CONFLICT and nothing is written', async () => {
    const { fake, svc } = setup();
    const e = fake.seedEntity({ from: '2024-04-01' as LocalDate, version: 3 });
    const r = await svc.create(
      ADMIN,
      PROPERTY,
      input({
        taxRegistration: '07ABCDE1234F1Z5',
        replacesEntityId: e.id,
        replacesVersion: 2,
        idempotency: { key: 'k-stale', requestHash: 'h3' },
      }),
      META,
    );
    expect(!r.ok && r.error.code).toBe('VERSION_CONFLICT');
    expect(fake.state.entities).toHaveLength(1);
  });

  it('RWA-01: a first entity dated in the future is refused and nothing is written', async () => {
    const { fake, svc } = setup();
    const before = fake.state.writes;
    const r = await svc.create(ADMIN, PROPERTY, input({ effectiveFrom: '2026-11-23' }), META);
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    expect(fake.state.writes).toBe(before);
    expect(fake.state.entities).toHaveLength(0);
  });

  it('RWA-01: an invalid IFSC is refused before the bank details are sealed or anything is written', async () => {
    const { fake, svc } = setup();
    const r = await svc.create(ADMIN, PROPERTY, input({ bank: { ...BANK, ifsc: 'BAD' } }), META);
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    expect(fake.sealCalls).toBe(0);
    expect(fake.state.writes).toBe(0);
  });

  it('RWA-01: the bank details are sealed once and only the last four digits are kept in clear', async () => {
    const { fake, svc } = setup();
    await svc.create(ADMIN, PROPERTY, input(), META);
    expect(fake.sealCalls).toBe(1);
    expect(fake.state.entities[0]?.accountLast4).toBe('9012');
  });
});

describe('OQ-67 a change while one entity is in force', () => {
  it('OQ-67: the change is effective the next property-local day, the predecessor ends that day, and the event says scheduled', async () => {
    const { fake, svc } = setup();
    const old = fake.seedEntity({ from: '2024-04-01' as LocalDate });
    const r = await svc.create(
      ADMIN,
      PROPERTY,
      input({
        legalName: 'New Trust',
        replacesEntityId: old.id,
        replacesVersion: old.version,
        idempotency: { key: 'k2', requestHash: 'h2' },
      }),
      META,
    );
    expect(r.ok && r.value.body.effectiveFrom).toBe('2026-11-23');
    expect(fake.state.entities.find((e) => e.id === old.id)?.effectiveTo).toBe('2026-11-23');
    expect(fake.state.outbox.at(-1)?.payload).toMatchObject({ change: 'scheduled', effectiveFrom: '2026-11-23' });
  });

  it('OQ-71 / OQ-04: a change is refused with ENTITY_CHANGE_BLOCKED while an account holds balance, and nothing is written', async () => {
    const { fake, svc } = setup();
    fake.seedEntity({ from: '2024-04-01' as LocalDate });
    fake.state.accounts.push({ balance: 15000, advance: 0 });
    const before = fake.state.writes;
    const r = await svc.create(ADMIN, PROPERTY, input({ idempotency: { key: 'k3', requestHash: 'h3' } }), META);
    expect(!r.ok && r.error.code).toBe('ENTITY_CHANGE_BLOCKED');
    expect(fake.state.writes).toBe(before);
  });

  it('OQ-71 / OQ-04: an advance blocks a change even with no dues', async () => {
    const { fake, svc } = setup();
    fake.seedEntity({ from: '2024-04-01' as LocalDate });
    fake.state.accounts.push({ balance: 0, advance: 500 });
    const r = await svc.create(ADMIN, PROPERTY, input({ idempotency: { key: 'k4', requestHash: 'h4' } }), META);
    expect(!r.ok && r.error.code).toBe('ENTITY_CHANGE_BLOCKED');
  });

  it('OQ-67: an unfinished invoice run blocks a change (the seam used from slice 5)', async () => {
    const { fake, svc } = setup();
    fake.seedEntity({ from: '2024-04-01' as LocalDate });
    fake.state.runs = 1;
    const r = await svc.create(ADMIN, PROPERTY, input({ idempotency: { key: 'k5', requestHash: 'h5' } }), META);
    expect(!r.ok && r.error.code).toBe('ENTITY_CHANGE_BLOCKED');
  });

  it('OQ-67: a second change while one is pending is refused with ENTITY_CHANGE_PENDING', async () => {
    const { fake, svc } = setup();
    fake.seedEntity({ from: '2024-04-01' as LocalDate, to: '2026-11-23' as LocalDate });
    fake.seedEntity({ from: '2026-11-23' as LocalDate });
    const r = await svc.create(ADMIN, PROPERTY, input({ idempotency: { key: 'k6', requestHash: 'h6' } }), META);
    expect(!r.ok && r.error.code).toBe('ENTITY_CHANGE_PENDING');
  });
});

describe('ADR-0007 idempotent create', () => {
  it('ADR-0007: a repeated key with the same request returns the first response and writes nothing again', async () => {
    const { fake, svc } = setup();
    const first = await svc.create(ADMIN, PROPERTY, input(), META);
    const writes = fake.state.writes;
    const second = await svc.create(ADMIN, PROPERTY, input(), META);
    expect(second.ok && second.value.replayed).toBe(true);
    expect(second.ok && second.value.body).toEqual(first.ok && first.value.body);
    expect(fake.state.writes).toBe(writes);
    expect(fake.state.entities).toHaveLength(1);
  });

  it('ADR-0007: the same key with another request is IDEMPOTENCY_KEY_REUSED', async () => {
    const { svc } = setup();
    await svc.create(ADMIN, PROPERTY, input(), META);
    const r = await svc.create(
      ADMIN,
      PROPERTY,
      input({ idempotency: { key: 'k-create-1', requestHash: 'other' } }),
      META,
    );
    expect(!r.ok && r.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });
});

describe('OQ-73 who may change the collecting entity', () => {
  it('OQ-73: a property manager cannot create an entity (FORBIDDEN) and nothing is written', async () => {
    const { fake, svc } = setup();
    const r = await svc.create(PM, PROPERTY, input(), META);
    expect(!r.ok && r.error.code).toBe('FORBIDDEN');
    expect(fake.state.writes).toBe(0);
  });

  it('OQ-73: an accountant cannot create an entity (FORBIDDEN)', async () => {
    const { svc } = setup();
    const r = await svc.create(ACCOUNTANT, PROPERTY, input(), META);
    expect(!r.ok && r.error.code).toBe('FORBIDDEN');
  });

  it('OQ-73: an accountant can read the entity but cannot change it (FORBIDDEN on update by role)', async () => {
    const { fake, svc } = setup();
    const e = fake.seedEntity({ from: '2024-04-01' as LocalDate });
    expect((await svc.list(ACCOUNTANT, PROPERTY, META)).ok).toBe(true);
    const r = await svc.update(ACCOUNTANT, PROPERTY, e.id, { legalName: 'Other' }, 1, META);
    expect(!r.ok && r.error.code).toBe('FORBIDDEN');
    expect(fake.state.entities[0]?.legalName).toBe('Green Meadows Maintenance Trust');
  });

  it('OQ-73: an accountant cannot cancel a change (FORBIDDEN on update by role)', async () => {
    const { fake, svc } = setup();
    const pending = fake.seedEntity({ from: '2026-11-23' as LocalDate });
    const r = await svc.cancelChange(ACCOUNTANT, PROPERTY, pending.id, 1, META);
    expect(!r.ok && r.error.code).toBe('FORBIDDEN');
  });

  it('OQ-73: a front desk user and a consumer cannot read the entity (FORBIDDEN)', async () => {
    const { svc } = setup();
    expect((await svc.list(FRONT_DESK, PROPERTY, META)).ok).toBe(false);
    expect((await svc.list(CONSUMER, PROPERTY, META)).ok).toBe(false);
  });

  it('OQ-73: an auditor reads the entity', async () => {
    const { fake, svc } = setup();
    fake.seedEntity({ from: '2024-04-01' as LocalDate });
    const r = await svc.list(AUDITOR, PROPERTY, META);
    expect(r.ok && r.value).toHaveLength(1);
  });
});

describe('BR-ACC-01 / NFR-08 tenant and property scope', () => {
  it('@isolation NFR-08: a property of another tenant answers NOT_FOUND, and the attempt is recorded after the transaction closes', async () => {
    const { fake, svc } = setup();
    const r = await svc.create(actor('TENANT_ADMIN', null, OTHER_TENANT), PROPERTY, input(), META);
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    expect(fake.denials).toEqual([{ type: 'denied', permission: 'billing_setup:create', txOpen: false }]);
    expect(fake.state.writes).toBe(0);
  });

  it('@isolation NFR-08: another property of the same tenant, outside the grant, answers NOT_FOUND', async () => {
    const { fake, svc } = setup();
    // The actor's grant is on PROPERTY only; OTHER_PROPERTY belongs to the same tenant but is outside the grant.
    const r = await svc.list(actor('PROPERTY_MANAGER', PROPERTY), OTHER_PROPERTY, META);
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    expect(fake.denials).toHaveLength(1);
  });

  it('BR-ACC-01 / ORG-04: a property without the billing module answers MODULE_DISABLED and writes nothing', async () => {
    const { fake, svc } = setup();
    fake.moduleEnabled = false;
    const r = await svc.create(ADMIN, PROPERTY, input(), META);
    expect(!r.ok && r.error.code).toBe('MODULE_DISABLED');
    expect(fake.state.writes).toBe(0);
  });
});

describe('RWA-01 update while unused', () => {
  it('RWA-01: an unused entity is patched, its version moves, the bank is re-sealed and masked, and the audit has no bank values', async () => {
    const { fake, svc } = setup();
    const e = fake.seedEntity({ from: '2024-04-01' as LocalDate });
    const r = await svc.update(
      ADMIN,
      PROPERTY,
      e.id,
      { legalName: 'Renamed Trust', bank: { ...BANK, accountNumber: '987654321098' } },
      1,
      META,
    );
    expect(r.ok).toBe(true);
    expect(r.ok && r.value).toMatchObject({
      legalName: 'Renamed Trust',
      version: 2,
      bank: { accountNumberMasked: 'XXXXXXXX1098' },
    });
    expect(fake.sealCalls).toBe(1);
    expect(JSON.stringify(fake.state.audit)).not.toContain('987654321098');
    expect(fake.state.audit.at(-1)?.action).toBe('receivables.collecting_entity.updated');
  });

  it('RWA-01: a tax registration edit follows the copy held on the entity series', async () => {
    const { fake, svc } = setup();
    const e = fake.seedEntity({ from: '2024-04-01' as LocalDate, tax: '29ABCDE1234F1Z5' });
    await svc.update(ADMIN, PROPERTY, e.id, { taxRegistration: '07ABCDE1234F1Z5' }, 1, META);
    expect(fake.state.series.filter((s) => s.collectingEntityId === e.id).map((s) => s.taxRegistration)).toEqual([
      '07ABCDE1234F1Z5',
      '07ABCDE1234F1Z5',
    ]);
  });

  it('RWA-01: a stale version answers VERSION_CONFLICT and changes nothing', async () => {
    const { fake, svc } = setup();
    const e = fake.seedEntity({ from: '2024-04-01' as LocalDate, version: 2 });
    const r = await svc.update(ADMIN, PROPERTY, e.id, { legalName: 'X' }, 1, META);
    expect(!r.ok && r.error.code).toBe('VERSION_CONFLICT');
    expect(fake.state.entities[0]?.legalName).toBe('Green Meadows Maintenance Trust');
  });

  it('RWA-01: a used entity cannot be patched (INVALID_STATE)', async () => {
    const { fake, svc } = setup();
    const e = fake.seedEntity({ from: '2024-04-01' as LocalDate, used: true });
    const r = await svc.update(ADMIN, PROPERTY, e.id, { legalName: 'X' }, 1, META);
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
  });

  it('M1 / RWA-01: the first entity may move its date to another financial year; its series keep their year (no edit rule)', async () => {
    const { fake, svc } = setup();
    const e = fake.seedEntity({ from: '2026-04-10' as LocalDate });
    const same = await svc.update(ADMIN, PROPERTY, e.id, { effectiveFrom: '2026-04-02' as LocalDate }, 1, META);
    expect(same.ok && same.value.effectiveFrom).toBe('2026-04-02');
    const other = await svc.update(ADMIN, PROPERTY, e.id, { effectiveFrom: '2025-06-01' as LocalDate }, 2, META);
    expect(other.ok && other.value.effectiveFrom).toBe('2025-06-01');
    expect(fake.state.series.every((s) => s.financialYear === 2026)).toBe(true);
  });

  it('M4 / OQ-04: a patch of an unused entity is refused with ENTITY_CHANGE_BLOCKED while an account holds a balance; nothing changes', async () => {
    const { fake, svc } = setup();
    const e = fake.seedEntity({ from: '2024-04-01' as LocalDate });
    fake.state.accounts.push({ balance: 100, advance: 0 });
    const r = await svc.update(ADMIN, PROPERTY, e.id, { legalName: 'Renamed' }, 1, META);
    expect(!r.ok && r.error.code).toBe('ENTITY_CHANGE_BLOCKED');
    expect(fake.state.entities[0]?.version).toBe(1);
  });

  it('RWA-01: the first entity cannot move into the future', async () => {
    const { fake, svc } = setup();
    const e = fake.seedEntity({ from: '2024-04-01' as LocalDate });
    const r = await svc.update(ADMIN, PROPERTY, e.id, { effectiveFrom: '2026-12-01' as LocalDate }, 1, META);
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
  });
});

describe('OQ-67 cancel a pending change', () => {
  it('OQ-67: a pending change is cancelled, the predecessor is in force again, and its unused series are retired', async () => {
    const { fake, svc } = setup();
    const old = fake.seedEntity({ from: '2024-04-01' as LocalDate, to: '2026-11-23' as LocalDate });
    const pending = fake.seedEntity({ from: '2026-11-23' as LocalDate });
    const r = await svc.cancelChange(ADMIN, PROPERTY, pending.id, 1, META);
    expect(r.ok && r.value.status).toBe('cancelled');
    expect(fake.state.entities.find((e) => e.id === old.id)?.effectiveTo).toBeNull();
    expect(
      fake.state.series.filter((s) => s.collectingEntityId === pending.id).every((s) => s.retiredAt !== null),
    ).toBe(true);
    expect(fake.state.outbox.at(-1)?.payload).toMatchObject({ change: 'cancelled', collectingEntityId: pending.id });
  });

  it('OQ-67: an entity already in force cannot be cancelled (INVALID_STATE)', async () => {
    const { fake, svc } = setup();
    const e = fake.seedEntity({ from: '2024-04-01' as LocalDate });
    const r = await svc.cancelChange(ADMIN, PROPERTY, e.id, 1, META);
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
  });
});

describe('RWA-01 reads', () => {
  it('RWA-01: the list shows every entity with its status and a masked bank, and a read writes nothing', async () => {
    const { fake, svc } = setup();
    fake.seedEntity({ from: '2024-04-01' as LocalDate, to: '2026-11-23' as LocalDate });
    fake.seedEntity({ from: '2026-11-23' as LocalDate });
    const before = fake.state.writes;
    const r = await svc.list(PM, PROPERTY, META);
    // The predecessor stays in force until the change date (its period ends the day the change starts).
    expect(r.ok && r.value.map((e) => e.status)).toEqual(['in_force', 'scheduled']);
    expect(fake.state.writes).toBe(before);
    expect(JSON.stringify(r)).not.toContain('123456789012');
  });

  it('RWA-01: a single entity read from another property answers NOT_FOUND', async () => {
    const { fake, svc } = setup();
    const e = fake.seedEntity({ from: '2024-04-01' as LocalDate });
    const r = await svc.get(actor('PROPERTY_MANAGER', PROPERTY), OTHER_PROPERTY, e.id, META);
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
  });

  it('RWA-01: an entity read as of today reports the business date in the property timezone, not UTC', async () => {
    expect(NOW.toISOString().slice(0, 10)).toBe('2026-11-22');
    const { fake, svc } = setup();
    fake.seedEntity({ from: '2024-04-01' as LocalDate });
    const r = await svc.get(PM, PROPERTY, fake.state.entities[0]?.id ?? '', META);
    expect(r.ok && r.value.status).toBe('in_force');
  });
});
