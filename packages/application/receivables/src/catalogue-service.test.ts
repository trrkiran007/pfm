import type { Actor, Grant } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { BillingSettingsService } from './billing-settings-service';
import { CatalogueService } from './catalogue-service';
import { FakeReceivables, META, OTHER_PROPERTY, PROPERTY, TENANT } from './testing';

const actor = (role: Grant['role'], propertyId: string | null = PROPERTY): Actor => ({
  userId: '0195f3a0-0000-7000-8000-0000000000a1',
  sessionId: '0195f3a0-0000-7000-8000-0000000000a2',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: PROPERTY,
  grants: [{ role, tenantId: TENANT, propertyId }],
});
const PM = actor('PROPERTY_MANAGER');
const ACCOUNTANT = actor('ACCOUNTANT');
const AUDITOR = actor('AUDITOR');
const FRONT_DESK = actor('FRONT_DESK');

const TYPE_A = '0195f3a0-0000-7000-8000-0000000000e1';
const TYPE_B = '0195f3a0-0000-7000-8000-0000000000e2';
const ROOT = '0195f3a0-0000-7000-8000-0000000000f1';
const TOWER = '0195f3a0-0000-7000-8000-0000000000f2';
const UNIT = '0195f3a0-0000-7000-8000-0000000000b1';
const MEMBER = '0195f3a0-0000-7000-8000-0000000000d1';
const MISSING = '0195f3a0-0000-7000-8000-0000000000ee';

const setup = () => {
  const fake = new FakeReceivables();
  return { fake, svc: new CatalogueService(fake.deps()) };
};

const head = (over: Record<string, unknown> = {}) => ({
  name: 'Maintenance',
  taxRateBp: 1800,
  hsnSac: '997212',
  ledgerCode: 'GL-4100',
  allocationPriority: 1,
  ...over,
});

describe('BIL-01 charge heads: create, read, edit', () => {
  it('BIL-01: an accountant creates a charge head; it is stored with version 1 and audited', async () => {
    const { fake, svc } = setup();
    const r = await svc.createChargeHead(ACCOUNTANT, PROPERTY, head(), META);
    expect(r.ok && r.value).toMatchObject({ name: 'Maintenance', taxRateBp: 1800, hsnSac: '997212', version: 1 });
    expect(fake.state.chargeHeads).toHaveLength(1);
    expect(fake.state.audit.at(-1)).toMatchObject({ action: 'receivables.charge_head.created', propertyId: PROPERTY });
  });

  it('BIL-01: an invalid head is refused with VALIDATION_FAILED and nothing is written', async () => {
    const { fake, svc } = setup();
    const r = await svc.createChargeHead(ACCOUNTANT, PROPERTY, head({ taxRateBp: 10001 }), META);
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    expect(fake.state.chargeHeads).toHaveLength(0);
  });

  it('BIL-01: two live heads of one property cannot share an allocation priority (409 CONFLICT, field named)', async () => {
    const { svc } = setup();
    await svc.createChargeHead(ACCOUNTANT, PROPERTY, head({ name: 'A', allocationPriority: 5 }), META);
    const r = await svc.createChargeHead(ACCOUNTANT, PROPERTY, head({ name: 'B', allocationPriority: 5 }), META);
    expect(!r.ok && r.error.code).toBe('CONFLICT');
    expect(!r.ok && r.error.details).toEqual([{ field: 'allocationPriority', message: expect.any(String) }]);
  });

  it('BIL-01: two live heads of one property cannot share a name, whatever the case (409 CONFLICT)', async () => {
    const { svc } = setup();
    await svc.createChargeHead(ACCOUNTANT, PROPERTY, head({ name: 'Water', allocationPriority: 1 }), META);
    const r = await svc.createChargeHead(ACCOUNTANT, PROPERTY, head({ name: 'WATER', allocationPriority: 2 }), META);
    expect(!r.ok && r.error.code).toBe('CONFLICT');
  });

  it('BIL-01: a head of another property is NOT_FOUND to this property, and one denial row is written', async () => {
    const { fake, svc } = setup();
    const other = fake.seedChargeHead({ propertyId: OTHER_PROPERTY });
    const before = fake.denials.length;
    const r = await svc.getChargeHead(ACCOUNTANT, PROPERTY, other.id, META);
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    expect(fake.denials.length - before).toBe(1);
  });

  it('BIL-01: a PATCH with a stale version is VERSION_CONFLICT and changes nothing', async () => {
    const { fake, svc } = setup();
    const created = await svc.createChargeHead(ACCOUNTANT, PROPERTY, head(), META);
    if (!created.ok) throw new Error('setup');
    const r = await svc.updateChargeHead(ACCOUNTANT, PROPERTY, created.value.id, { taxRateBp: 500 }, 7, META);
    expect(!r.ok && r.error.code).toBe('VERSION_CONFLICT');
    expect(fake.state.chargeHeads[0]?.taxRateBp).toBe(1800);
  });

  it('BIL-01: a PATCH naming no field is 400 "nothing to change" and writes nothing', async () => {
    const { fake, svc } = setup();
    const created = await svc.createChargeHead(ACCOUNTANT, PROPERTY, head(), META);
    if (!created.ok) throw new Error('setup');
    const before = fake.state.audit.length;
    const r = await svc.updateChargeHead(ACCOUNTANT, PROPERTY, created.value.id, {}, 1, META);
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    expect(fake.state.audit.length).toBe(before);
  });

  it('BIL-01: a PATCH bumps the version and audits before and after', async () => {
    const { fake, svc } = setup();
    const created = await svc.createChargeHead(ACCOUNTANT, PROPERTY, head(), META);
    if (!created.ok) throw new Error('setup');
    const r = await svc.updateChargeHead(ACCOUNTANT, PROPERTY, created.value.id, { taxRateBp: 500 }, 1, META);
    expect(r.ok && r.value).toMatchObject({ taxRateBp: 500, version: 2 });
    expect(fake.state.audit.at(-1)).toMatchObject({
      action: 'receivables.charge_head.updated',
      before: { taxRateBp: 1800 },
      after: { taxRateBp: 500 },
    });
  });

  it('BIL-01 / BR-ACC-01: the front desk cannot create a head; the auditor reads but does not write', async () => {
    const { svc } = setup();
    expect((await svc.createChargeHead(FRONT_DESK, PROPERTY, head(), META)).ok).toBe(false);
    expect((await svc.createChargeHead(AUDITOR, PROPERTY, head(), META)).ok).toBe(false);
    expect((await svc.listChargeHeads(AUDITOR, PROPERTY, { limit: 10 }, META)).ok).toBe(true);
  });

  it('ORG-07 / BIL-01: on an archived property a write is 422 PROPERTY_ARCHIVED and a read still answers', async () => {
    const { fake, svc } = setup();
    fake.archivedProperties.add(PROPERTY);
    const w = await svc.createChargeHead(ACCOUNTANT, PROPERTY, head(), META);
    expect(!w.ok && w.error.code).toBe('PROPERTY_ARCHIVED');
    expect(fake.state.chargeHeads).toHaveLength(0);
    expect((await svc.listChargeHeads(PM, PROPERTY, { limit: 10 }, META)).ok).toBe(true);
  });

  it('API-08: the charge head list is keyset-paged by id; the cursor walks every head once', async () => {
    const { fake, svc } = setup();
    fake.seedChargeHead({ name: 'A', allocationPriority: 1 });
    fake.seedChargeHead({ name: 'B', allocationPriority: 2 });
    fake.seedChargeHead({ name: 'C', allocationPriority: 3 });
    const first = await svc.listChargeHeads(PM, PROPERTY, { limit: 2 }, META);
    if (!first.ok) throw new Error('list');
    expect(first.value.items).toHaveLength(2);
    expect(first.value.nextCursor).not.toBeNull();
    const second = await svc.listChargeHeads(
      PM,
      PROPERTY,
      { limit: 2, cursor: first.value.nextCursor ?? undefined },
      META,
    );
    expect(second.ok && second.value.items).toHaveLength(1);
    expect(second.ok && second.value.nextCursor).toBeNull();
  });
});

describe('BIL-01 first billing setup copies the template charge heads once', () => {
  it('BIL-01: the first billing-settings write copies the template heads in priority order; a later write copies none', async () => {
    const fake = new FakeReceivables();
    fake.templateChargeHeads = [
      { name: 'Maintenance', taxRateBp: 1800, taxCode: '997212' },
      { name: 'Water', taxRateBp: 0, taxCode: null },
    ];
    const settings = new BillingSettingsService(fake.deps());
    await settings.update(ACCOUNTANT, PROPERTY, { invoiceDay: 5 }, 1, META);
    const copied = fake.state.chargeHeads.map((h) => [h.name, h.allocationPriority, h.hsnSac]);
    expect(copied).toEqual([
      ['Maintenance', 1, '997212'],
      ['Water', 2, null],
    ]);
    await settings.update(ACCOUNTANT, PROPERTY, { invoiceDay: 6 }, 2, META);
    expect(fake.state.chargeHeads).toHaveLength(2);
  });
});

describe('BIL-02 fee plans with lines', () => {
  const plan = (over: Record<string, unknown> = {}) => ({
    name: 'Standard',
    cycle: 'monthly',
    lines: [],
    ...over,
  });

  it('BIL-02: a plan with a fixed, a per-area and a per-unit-type line is stored with its lines in order', async () => {
    const { fake, svc } = setup();
    const h = fake.seedChargeHead({});
    fake.facts.unitTypes.push(TYPE_A); // M2 setup: the per-unit-type line names a unit type of this property
    const r = await svc.createFeePlan(
      ACCOUNTANT,
      PROPERTY,
      plan({
        lines: [
          { kind: 'fixed', chargeHeadId: h.id, amountMinor: 50000n },
          { kind: 'per_area', chargeHeadId: h.id, ratePerUnitMinor: 350n, rateUom: 'sqft' },
          { kind: 'per_unit_type', chargeHeadId: h.id, unitTypeId: TYPE_A, amountMinor: 120000n },
        ],
      }),
      META,
    );
    if (!r.ok) throw new Error('create');
    expect(r.value.lines.map((l) => l.kind)).toEqual(['fixed', 'per_area', 'per_unit_type']);
    expect(r.value.lines.map((l) => l.sortOrder)).toEqual([1, 2, 3]);
    expect(r.value.cycleMatchesProperty).toBe(true);
  });

  it('BIL-02: a line naming a charge head of another property is refused (VALIDATION_FAILED, field named)', async () => {
    const { fake, svc } = setup();
    const foreign = fake.seedChargeHead({ propertyId: OTHER_PROPERTY });
    const r = await svc.createFeePlan(
      ACCOUNTANT,
      PROPERTY,
      plan({ lines: [{ kind: 'fixed', chargeHeadId: foreign.id, amountMinor: 1n }] }),
      META,
    );
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    expect(!r.ok && r.error.details?.[0]).toMatchObject({ field: 'lines[0].chargeHeadId' });
    expect(fake.state.feePlans).toHaveLength(0);
  });

  it('OQ-63: a plan on a cycle other than the property cycle is stored and reports the mismatch', async () => {
    const { fake, svc } = setup();
    const h = fake.seedChargeHead({});
    const r = await svc.createFeePlan(
      ACCOUNTANT,
      PROPERTY,
      plan({ cycle: 'quarterly', lines: [{ kind: 'fixed', chargeHeadId: h.id, amountMinor: 1n }] }),
      META,
    );
    if (!r.ok) throw new Error('create');
    const read = await svc.getFeePlan(PM, PROPERTY, r.value.id, META);
    expect(read.ok && read.value).toMatchObject({ cycle: 'quarterly', cycleMatchesProperty: false });
  });

  it('BIL-02: an edit replaces the lines, bumps the version and leaves the earlier lines out of every read', async () => {
    const { fake, svc } = setup();
    const h = fake.seedChargeHead({});
    const created = await svc.createFeePlan(
      ACCOUNTANT,
      PROPERTY,
      plan({ lines: [{ kind: 'fixed', chargeHeadId: h.id, amountMinor: 100n }] }),
      META,
    );
    if (!created.ok) throw new Error('create');
    const edited = await svc.updateFeePlan(
      ACCOUNTANT,
      PROPERTY,
      created.value.id,
      { lines: [{ kind: 'fixed', chargeHeadId: h.id, amountMinor: 200n }] },
      1,
      META,
    );
    expect(edited.ok && edited.value).toMatchObject({ version: 2 });
    const read = await svc.getFeePlan(PM, PROPERTY, created.value.id, META);
    expect(read.ok && read.value.lines.map((l) => l.amountMinor)).toEqual([200n]);
  });

  it('BIL-02: a plan edit writes one audit row and nothing else (no invoice or ledger write)', async () => {
    const { fake, svc } = setup();
    const h = fake.seedChargeHead({});
    const created = await svc.createFeePlan(
      ACCOUNTANT,
      PROPERTY,
      plan({ lines: [{ kind: 'fixed', chargeHeadId: h.id, amountMinor: 100n }] }),
      META,
    );
    if (!created.ok) throw new Error('create');
    const before = fake.state.audit.length;
    await svc.updateFeePlan(ACCOUNTANT, PROPERTY, created.value.id, { name: 'Renamed' }, 1, META);
    expect(fake.state.audit.length - before).toBe(1);
    expect(fake.state.audit.at(-1)).toMatchObject({ action: 'receivables.fee_plan.updated' });
  });

  it('BIL-02: a PATCH naming no field is 400; a stale version is VERSION_CONFLICT', async () => {
    const { fake, svc } = setup();
    const h = fake.seedChargeHead({});
    const created = await svc.createFeePlan(
      ACCOUNTANT,
      PROPERTY,
      plan({ lines: [{ kind: 'fixed', chargeHeadId: h.id, amountMinor: 100n }] }),
      META,
    );
    if (!created.ok) throw new Error('create');
    expect((await svc.updateFeePlan(ACCOUNTANT, PROPERTY, created.value.id, {}, 1, META)).ok).toBe(false);
    const stale = await svc.updateFeePlan(ACCOUNTANT, PROPERTY, created.value.id, { name: 'X' }, 9, META);
    expect(!stale.ok && stale.error.code).toBe('VERSION_CONFLICT');
  });

  it('BIL-02: a plan name is unique among live plans of the property (409 CONFLICT)', async () => {
    const { fake, svc } = setup();
    const h = fake.seedChargeHead({});
    const line = [{ kind: 'fixed' as const, chargeHeadId: h.id, amountMinor: 1n }];
    await svc.createFeePlan(ACCOUNTANT, PROPERTY, plan({ lines: line }), META);
    const again = await svc.createFeePlan(ACCOUNTANT, PROPERTY, plan({ lines: line }), META);
    expect(!again.ok && again.error.code).toBe('CONFLICT');
  });

  it('BIL-02: the plan list filters by cycle and pages by id', async () => {
    const { fake, svc } = setup();
    fake.seedFeePlan({ cycle: 'monthly' });
    fake.seedFeePlan({ cycle: 'yearly' });
    const r = await svc.listFeePlans(PM, PROPERTY, { limit: 10, cycle: 'yearly' }, META);
    expect(r.ok && r.value.items.map((p) => p.cycle)).toEqual(['yearly']);
  });
});

describe('BIL-03 assignments: one live assignment per target', () => {
  it('BIL-03: a plan is assigned to a unit; a second live assignment for the same target is 409 CONFLICT', async () => {
    const { fake, svc } = setup();
    fake.seedUnit({ id: UNIT, unitTypeId: TYPE_A, areaX100: 123450n, areaUom: 'sqft', ancestry: [ROOT, TOWER] });
    const plan = fake.seedFeePlan({});
    const first = await svc.createAssignment(
      ACCOUNTANT,
      PROPERTY,
      { feePlanId: plan.id, targetType: 'unit', targetId: UNIT },
      META,
    );
    expect(first.ok).toBe(true);
    const second = await svc.createAssignment(
      ACCOUNTANT,
      PROPERTY,
      { feePlanId: plan.id, targetType: 'unit', targetId: UNIT },
      META,
    );
    expect(!second.ok && second.error.code).toBe('CONFLICT');
  });

  it('BIL-03: a target that the property does not hold is refused (VALIDATION_FAILED, targetId)', async () => {
    const { fake, svc } = setup();
    const plan = fake.seedFeePlan({});
    const r = await svc.createAssignment(
      ACCOUNTANT,
      PROPERTY,
      { feePlanId: plan.id, targetType: 'unit', targetId: MISSING },
      META,
    );
    expect(!r.ok && r.error.details?.[0]).toMatchObject({ field: 'targetId' });
  });

  it('BIL-03: a structure node the property holds is accepted; one it does not hold is NOT_FOUND', async () => {
    const { fake, svc } = setup();
    const plan = fake.seedFeePlan({});
    fake.facts.structureNodes.push(TOWER);
    const ok = await svc.createAssignment(
      ACCOUNTANT,
      PROPERTY,
      { feePlanId: plan.id, targetType: 'structure_node', targetId: TOWER },
      META,
    );
    expect(ok.ok).toBe(true);
    const missing = await svc.createAssignment(
      ACCOUNTANT,
      PROPERTY,
      { feePlanId: plan.id, targetType: 'structure_node', targetId: MISSING },
      META,
    );
    expect(!missing.ok && missing.error.code).toBe('NOT_FOUND');
  });

  it('BIL-03: a unit type the property holds is accepted; one it does not hold is NOT_FOUND', async () => {
    const { fake, svc } = setup();
    const plan = fake.seedFeePlan({});
    fake.facts.unitTypes.push(TYPE_A);
    const ok = await svc.createAssignment(
      ACCOUNTANT,
      PROPERTY,
      { feePlanId: plan.id, targetType: 'unit_type', targetId: TYPE_A },
      META,
    );
    expect(ok.ok).toBe(true);
    const missing = await svc.createAssignment(
      ACCOUNTANT,
      PROPERTY,
      { feePlanId: plan.id, targetType: 'unit_type', targetId: TYPE_B },
      META,
    );
    expect(!missing.ok && missing.error.code).toBe('NOT_FOUND');
  });

  it('OQ-64: the property default for members must name the property itself', async () => {
    const { fake, svc } = setup();
    const plan = fake.seedFeePlan({});
    const r = await svc.createAssignment(
      ACCOUNTANT,
      PROPERTY,
      { feePlanId: plan.id, targetType: 'property_members', targetId: MEMBER },
      META,
    );
    expect(!r.ok && r.error.details?.[0]).toMatchObject({ field: 'targetId' });
    const ok = await svc.createAssignment(
      ACCOUNTANT,
      PROPERTY,
      { feePlanId: plan.id, targetType: 'property_members', targetId: PROPERTY },
      META,
    );
    expect(ok.ok).toBe(true);
  });

  it('BIL-03: an assignment naming a plan of another property is refused (VALIDATION_FAILED, feePlanId)', async () => {
    const { fake, svc } = setup();
    fake.seedMember({ id: MEMBER });
    const foreign = fake.seedFeePlan({ propertyId: OTHER_PROPERTY });
    const r = await svc.createAssignment(
      ACCOUNTANT,
      PROPERTY,
      { feePlanId: foreign.id, targetType: 'member', targetId: MEMBER },
      META,
    );
    expect(!r.ok && r.error.details?.[0]).toMatchObject({ field: 'feePlanId' });
  });

  it('BIL-03: a delete soft-deletes and is audited; the same target can be assigned again afterwards', async () => {
    const { fake, svc } = setup();
    fake.seedMember({ id: MEMBER });
    const plan = fake.seedFeePlan({});
    const made = await svc.createAssignment(
      ACCOUNTANT,
      PROPERTY,
      { feePlanId: plan.id, targetType: 'member', targetId: MEMBER },
      META,
    );
    if (!made.ok) throw new Error('create');
    const gone = await svc.deleteAssignment(ACCOUNTANT, PROPERTY, made.value.id, META);
    expect(gone.ok).toBe(true);
    expect(fake.state.audit.at(-1)).toMatchObject({ action: 'receivables.fee_plan_assignment.deleted' });
    expect(fake.state.assignments.find((a) => a.id === made.value.id)?.deletedAt).not.toBeNull();
    const again = await svc.createAssignment(
      ACCOUNTANT,
      PROPERTY,
      { feePlanId: plan.id, targetType: 'member', targetId: MEMBER },
      META,
    );
    expect(again.ok).toBe(true);
  });

  it('BR-ACC-01: an assignment of another property is NOT_FOUND to this one, with one denial row', async () => {
    const { fake, svc } = setup();
    const foreign = fake.seedAssignment({ propertyId: OTHER_PROPERTY });
    const before = fake.denials.length;
    const r = await svc.deleteAssignment(ACCOUNTANT, PROPERTY, foreign.id, META);
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    expect(fake.denials.length - before).toBe(1);
  });
});

describe('BR-BIL-02 batched resolution: one published call and one transaction for any number of units', () => {
  it('BR-BIL-02: 200 units resolve with the precedence of the domain, through one unit-facts call and one transaction', async () => {
    const { fake, svc } = setup();
    const unitPlan = fake.seedFeePlan({});
    const typePlan = fake.seedFeePlan({ name: 'Type plan' });
    fake.seedAssignment({ targetType: 'structure_node', targetId: TOWER, feePlanId: unitPlan.id });
    fake.seedAssignment({ targetType: 'unit_type', targetId: TYPE_A, feePlanId: typePlan.id });
    const ids = Array.from(
      { length: 200 },
      (_, i) => `0195f3a0-0000-7000-8000-${String(0x1000 + i).padStart(12, '0')}`,
    );
    ids.forEach((id, i) =>
      fake.seedUnit({
        id,
        unitTypeId: i < 150 ? TYPE_A : TYPE_B,
        areaX100: null,
        areaUom: null,
        ancestry: i % 2 ? [ROOT, TOWER] : [ROOT],
      }),
    );
    const calls = fake.partyCalls.units;
    const runs = fake.txRuns;
    const r = await svc.resolvePlans(PM, PROPERTY, { unitIds: ids, memberIds: [] }, META);
    expect(fake.partyCalls.units - calls).toBe(1);
    expect(fake.txRuns - runs).toBe(1);
    if (!r.ok) throw new Error('resolve');
    expect(r.value.units).toHaveLength(200);
    const bySource = (s: string) => r.value.units.filter((u) => u.resolution.ok && u.resolution.source === s).length;
    // Odd units sit under the tower (node wins over type, whatever their type): 100. Even units under the root only:
    // type A (even i < 150) takes the unit-type plan, 75; type B (even i >= 150) has no plan, 25.
    expect(bySource('structure_node')).toBe(100);
    expect(bySource('unit_type')).toBe(75);
    expect(r.value.units.filter((u) => !u.resolution.ok)).toHaveLength(25);
  });

  it('OQ-64: a member with no individual assignment takes the property default; a unit never does', async () => {
    const { fake, svc } = setup();
    fake.seedMember({ id: MEMBER });
    const def = fake.seedFeePlan({});
    fake.seedAssignment({ targetType: 'property_members', targetId: PROPERTY, feePlanId: def.id });
    fake.seedUnit({ id: UNIT, unitTypeId: TYPE_A, areaX100: null, areaUom: null, ancestry: [ROOT] });
    const r = await svc.resolvePlans(PM, PROPERTY, { unitIds: [UNIT], memberIds: [MEMBER] }, META);
    if (!r.ok) throw new Error('resolve');
    expect(r.value.members[0]?.resolution).toMatchObject({ ok: true, source: 'property_default' });
    expect(r.value.units[0]?.resolution).toEqual({ ok: false, code: 'NO_FEE_PLAN' });
  });
});

describe('I4 slice 4 fix pass: the catalogue rules and their audit', () => {
  it("M2: a per-unit-type line names a unit type of this property; another property's type is NOT_FOUND", async () => {
    const { fake, svc } = setup();
    const h = fake.seedChargeHead({});
    fake.facts.unitTypes.push(TYPE_A);
    const r = await svc.createFeePlan(
      ACCOUNTANT,
      PROPERTY,
      {
        name: 'Typed',
        cycle: 'monthly',
        lines: [{ kind: 'per_unit_type', chargeHeadId: h.id, unitTypeId: TYPE_B, amountMinor: 1n }],
      },
      META,
    );
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    expect(fake.state.feePlans).toHaveLength(0);
  });

  it("M4: a fee plan create audits every line's content (kind, head, paise, unit of measure, unit type) in after", async () => {
    const { fake, svc } = setup();
    const h = fake.seedChargeHead({});
    await svc.createFeePlan(
      ACCOUNTANT,
      PROPERTY,
      {
        name: 'Audited',
        cycle: 'monthly',
        lines: [{ kind: 'per_area', chargeHeadId: h.id, ratePerUnitMinor: 350n, rateUom: 'sqft' }],
      },
      META,
    );
    expect(fake.state.audit.at(-1)).toMatchObject({
      action: 'receivables.fee_plan.created',
      after: {
        lines: [
          {
            kind: 'per_area',
            chargeHeadId: h.id,
            ratePerUnitMinor: 350,
            rateUom: 'sqft',
            amountMinor: null,
            unitTypeId: null,
          },
        ],
      },
    });
  });

  it('M4: a fee plan edit audits the line content before and after', async () => {
    const { fake, svc } = setup();
    const h = fake.seedChargeHead({});
    const created = await svc.createFeePlan(
      ACCOUNTANT,
      PROPERTY,
      { name: 'Edited', cycle: 'monthly', lines: [{ kind: 'fixed', chargeHeadId: h.id, amountMinor: 100n }] },
      META,
    );
    if (!created.ok) throw new Error('setup');
    await svc.updateFeePlan(
      ACCOUNTANT,
      PROPERTY,
      created.value.id,
      { lines: [{ kind: 'fixed', chargeHeadId: h.id, amountMinor: 200n }] },
      1,
      META,
    );
    expect(fake.state.audit.at(-1)).toMatchObject({
      action: 'receivables.fee_plan.updated',
      before: { lines: [{ kind: 'fixed', amountMinor: 100 }] },
      after: { lines: [{ kind: 'fixed', amountMinor: 200 }] },
    });
  });

  it('m12: the plan list reads lines only when asked (withLines), so a plain list carries none', async () => {
    const { fake, svc } = setup();
    const h = fake.seedChargeHead({});
    const created = await svc.createFeePlan(
      ACCOUNTANT,
      PROPERTY,
      { name: 'Lazy', cycle: 'monthly', lines: [{ kind: 'fixed', chargeHeadId: h.id, amountMinor: 1n }] },
      META,
    );
    if (!created.ok) throw new Error('setup');
    const plain = await svc.listFeePlans(PM, PROPERTY, { limit: 10, withLines: false }, META);
    expect(plain.ok && plain.value.items[0]?.lines).toEqual([]);
    const full = await svc.listFeePlans(PM, PROPERTY, { limit: 10, withLines: true }, META);
    expect(full.ok && full.value.items[0]?.lines).toHaveLength(1);
  });

  it('m2: a unit target is checked through the unit-existence port, not the full unit facts', async () => {
    const { fake, svc } = setup();
    fake.seedUnit({ id: UNIT, unitTypeId: TYPE_A, areaX100: null, areaUom: null, ancestry: [] });
    const plan = fake.seedFeePlan({});
    const before = fake.partyCalls.unitsExist;
    const r = await svc.createAssignment(
      ACCOUNTANT,
      PROPERTY,
      { feePlanId: plan.id, targetType: 'unit', targetId: UNIT },
      META,
    );
    expect(r.ok).toBe(true);
    expect(fake.partyCalls.unitsExist - before).toBe(1);
  });

  it('C5: resolvePlans answers only the members the property holds, in the same batched call', async () => {
    const { fake, svc } = setup();
    fake.seedMember({ id: MEMBER });
    const r = await svc.resolvePlans(PM, PROPERTY, { unitIds: [], memberIds: [MEMBER, MISSING] }, META);
    expect(r.ok && r.value.members.map((m) => m.memberId)).toEqual([MEMBER]);
  });

  it('C7: a property default named in upper case is stored in lower case and is the same target', async () => {
    const { fake, svc } = setup();
    const plan = fake.seedFeePlan({});
    const r = await svc.createAssignment(
      ACCOUNTANT,
      PROPERTY,
      { feePlanId: plan.id, targetType: 'property_members', targetId: PROPERTY.toUpperCase() },
      META,
    );
    expect(r.ok && r.value.targetId).toBe(PROPERTY);
  });

  it('m3 / BIL-01: the template copy skips an invalid or duplicate entry, never blocks the settings PATCH, and records the skip', async () => {
    const fake = new FakeReceivables();
    fake.templateChargeHeads = [
      { name: 'Maintenance', taxRateBp: 1800, taxCode: '997212' },
      { name: 'Bad code', taxRateBp: 0, taxCode: 'ab' },
      { name: 'maintenance', taxRateBp: 0, taxCode: null },
    ];
    const settings = new BillingSettingsService(fake.deps());
    const r = await settings.update(ACCOUNTANT, PROPERTY, { invoiceDay: 5 }, 1, META);
    expect(r.ok).toBe(true);
    expect(fake.state.chargeHeads.map((h) => h.name)).toEqual(['Maintenance']);
    expect(fake.state.audit.at(-1)).toMatchObject({
      action: 'receivables.billing_settings.updated',
      after: { chargeHeadsCopied: 1, chargeHeadsSkipped: 2 },
    });
  });
});
