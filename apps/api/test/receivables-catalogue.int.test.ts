import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { parkingFixture, unitType, type ParkingFixture } from './support/registry';
import { auditRows, buildWorld, createProperty, type TenantWorld, type World } from './support/world';

/**
 * I4 slice 4 over HTTP (BIL-01, BIL-02, BIL-03; API-08; ORG-07; BR-ACC-01). Charge heads, fee plans with lines, and the
 * assignments of a plan. Every operation: happy path, validation, permission, tenant and property isolation (an audited
 * 404), archived refusal, version conflict, no-op PATCH, keyset paging, fields and include.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
}, 300_000);
afterAll(async () => {
  await h?.close();
});

let serial = 0;
const next = () => ++serial;
const charge = (over: Record<string, unknown> = {}) => ({
  name: `Head ${h.ids.next().slice(-8)}`,
  taxRateBp: 1800,
  hsnSac: '997212',
  ledgerCode: 'GL-4100',
  allocationPriority: 500 + next(),
  ...over,
});

const denialsOf = async (actorId: string) =>
  (await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [actorId])).length;

/** A property with a head, a plan with one fixed line, one unit assignment, and the names the isolation loop needs. */
async function newPropertyWithFixture() {
  const p2 = await createProperty(h, a.admin.accessToken, `Iso ${h.ids.next().slice(-6)}`);
  const fx2 = await parkingFixture(h, a.admin.accessToken, p2, [
    { name: 'Tower A', floors: 'B1..2', positions: 2, spaces: 1 },
  ]);
  const head = await newHead(p2, a.admin.accessToken);
  const plan = await newPlan(p2, a.admin.accessToken, [fixedLine(head.id)]);
  const unit = Object.values(fx2.flats)[0]!;
  const made = await assign(p2, a.admin.accessToken, plan.id, 'unit', unit);
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return {
    p: p2,
    head: { id: head.id as string },
    plan: { id: plan.id as string, lines: plan.lines as { chargeHeadId?: string }[] },
    unit,
    assignment: made.body.id as string,
  };
}

const fixedLine = (headId: string, amountMinor = 1000) => ({ kind: 'fixed', chargeHeadId: headId, amountMinor });
const del = (p: string, id: string, token: string) =>
  h.req('delete', `/properties/${p}/fee-plan-assignments/${id}`, { token });
const assign = (p: string, token: string, feePlanId: string, targetType: string, targetId: string) =>
  h.post(`/properties/${p}/fee-plan-assignments`, token, { feePlanId, targetType, targetId });

async function newHead(propertyId: string, token: string, over: Record<string, unknown> = {}) {
  const res = await h.post(`/properties/${propertyId}/charge-heads`, token, charge(over));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

async function newPlan(propertyId: string, token: string, lines: unknown[], over: Record<string, unknown> = {}) {
  const res = await h.post(`/properties/${propertyId}/fee-plans`, token, {
    name: `Plan ${h.ids.next().slice(-8)}`,
    cycle: 'monthly',
    lines,
    ...over,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

describe('BIL-01 charge heads over HTTP', () => {
  it('BIL-01: an accountant creates, reads, edits and lists a charge head; fields select what they name', async () => {
    const p = await createProperty(h, a.admin.accessToken, `Heads ${h.ids.next().slice(-6)}`);
    const created = await newHead(p, a.admin.accessToken, { name: 'Maintenance' });
    expect(created).toMatchObject({ name: 'Maintenance', taxRateBp: 1800, hsnSac: '997212', version: 1 });
    const read = await h.get(`/properties/${p}/charge-heads/${created.id}`, a.admin.accessToken);
    expect(read.status).toBe(200);
    const patched = await h.patch(`/properties/${p}/charge-heads/${created.id}`, a.admin.accessToken, {
      version: 1,
      taxRateBp: 500,
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body).toMatchObject({ taxRateBp: 500, version: 2 });
    const list = await h.get(`/properties/${p}/charge-heads`, a.admin.accessToken);
    expect(list.body.items.map((x: { id: string }) => x.id)).toContain(created.id);
    const narrow = await h.get(`/properties/${p}/charge-heads/${created.id}`, a.admin.accessToken, {
      fields: 'name,taxRateBp',
    });
    expect(Object.keys(narrow.body).sort()).toEqual(['id', 'name', 'taxRateBp']);
  });

  it('BIL-01: a body outside the rules is 400 VALIDATION_FAILED and nothing is stored', async () => {
    const p = await createProperty(h, a.admin.accessToken, `Heads ${h.ids.next().slice(-6)}`);
    const rate = await h.post(`/properties/${p}/charge-heads`, a.admin.accessToken, charge({ taxRateBp: 10001 }));
    expect(rate.status).toBe(400);
    expect(rate.body.error.code).toBe('VALIDATION_FAILED');
    const hsn = await h.post(`/properties/${p}/charge-heads`, a.admin.accessToken, charge({ hsnSac: '12 3' }));
    expect(hsn.status).toBe(400);
    const list = await h.get(`/properties/${p}/charge-heads`, a.admin.accessToken);
    expect(list.body.items).toEqual([]);
  });

  it('BIL-01: a PATCH naming no field is 400; a stale version is 409 VERSION_CONFLICT', async () => {
    const p = await createProperty(h, a.admin.accessToken, `Heads ${h.ids.next().slice(-6)}`);
    const head = await newHead(p, a.admin.accessToken);
    const noop = await h.patch(`/properties/${p}/charge-heads/${head.id}`, a.admin.accessToken, { version: 1 });
    expect(noop.status).toBe(400);
    const stale = await h.patch(`/properties/${p}/charge-heads/${head.id}`, a.admin.accessToken, {
      version: 9,
      taxRateBp: 0,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
  });

  it('BIL-01: a second head with the same name or priority is 409 CONFLICT, naming the field', async () => {
    const p = await createProperty(h, a.admin.accessToken, `Heads ${h.ids.next().slice(-6)}`);
    const first = await newHead(p, a.admin.accessToken, { name: 'Water', allocationPriority: 7 });
    const sameName = await h.post(
      `/properties/${p}/charge-heads`,
      a.admin.accessToken,
      charge({ name: 'WATER', allocationPriority: 8 }),
    );
    expect(sameName.status).toBe(409);
    expect(sameName.body.error.code).toBe('CONFLICT');
    const samePriority = await h.post(
      `/properties/${p}/charge-heads`,
      a.admin.accessToken,
      charge({ allocationPriority: first.allocationPriority }),
    );
    expect(samePriority.status).toBe(409);
    expect(samePriority.body.error.details?.[0]?.field).toBe('allocationPriority');
  });

  it('BIL-01 / BR-ACC-01: the auditor reads and cannot write; the front desk neither reads nor writes', async () => {
    const p = a.p1;
    const head = await newHead(p, a.admin.accessToken);
    expect((await h.get(`/properties/${p}/charge-heads/${head.id}`, a.auditor.accessToken)).status).toBe(200);
    expect((await h.post(`/properties/${p}/charge-heads`, a.auditor.accessToken, charge())).status).toBe(403);
    expect((await h.get(`/properties/${p}/charge-heads`, a.frontDesk.accessToken)).status).toBe(403);
    expect((await h.post(`/properties/${p}/charge-heads`, a.frontDesk.accessToken, charge())).status).toBe(403);
  });

  it('BR-ACC-01: another tenant reads a head: 404 and exactly one access.denied row for that actor', async () => {
    const p = await createProperty(h, a.admin.accessToken, `Heads ${h.ids.next().slice(-6)}`);
    const head = await newHead(p, a.admin.accessToken);
    const before = await denialsOf(b.admin.userId);
    const res = await h.get(`/properties/${p}/charge-heads/${head.id}`, b.admin.accessToken);
    expect(res.status).toBe(404);
    expect(await denialsOf(b.admin.userId)).toBe(before + 1);
  });

  it('BR-ACC-01: a tenant administrator who holds both properties asks for a head of property 1 under property 2: 404, one denial row', async () => {
    const head = await newHead(a.p1, a.admin.accessToken);
    const before = await denialsOf(a.admin.userId);
    const res = await h.get(`/properties/${a.p2}/charge-heads/${head.id}`, a.admin.accessToken);
    expect(res.status).toBe(404);
    expect(await denialsOf(a.admin.userId)).toBe(before + 1);
  });

  it('ORG-07: a write on an archived property is 422 PROPERTY_ARCHIVED; a read still answers 200', async () => {
    const p = await createProperty(h, a.admin.accessToken, `Archived ${h.ids.next().slice(-6)}`);
    const head = await newHead(p, a.admin.accessToken);
    const archive = await h.post(`/properties/${p}/archive`, a.admin.accessToken, { version: 1 });
    expect(archive.status, JSON.stringify(archive.body)).toBe(200);
    const write = await h.post(`/properties/${p}/charge-heads`, a.admin.accessToken, charge());
    expect(write.status).toBe(422);
    expect(write.body.error.code).toBe('PROPERTY_ARCHIVED');
    expect((await h.get(`/properties/${p}/charge-heads/${head.id}`, a.admin.accessToken)).status).toBe(200);
  });

  it('API-08: the charge-head list pages by cursor and every head is listed once', async () => {
    const p = await createProperty(h, a.admin.accessToken, `Heads ${h.ids.next().slice(-6)}`);
    const ids = [
      await newHead(p, a.admin.accessToken),
      await newHead(p, a.admin.accessToken),
      await newHead(p, a.admin.accessToken),
    ].map((x) => x.id);
    const first = await h.get(`/properties/${p}/charge-heads`, a.admin.accessToken, { limit: 2 });
    expect(first.body.items).toHaveLength(2);
    expect(first.body.pageInfo.nextCursor).toBeTruthy();
    const second = await h.get(`/properties/${p}/charge-heads`, a.admin.accessToken, {
      limit: 2,
      cursor: first.body.pageInfo.nextCursor,
    });
    const seen = [...first.body.items, ...second.body.items].map((x: { id: string }) => x.id);
    expect(seen.sort()).toEqual([...ids].sort());
    expect(second.body.pageInfo.nextCursor).toBeNull();
  });
});

describe('BIL-02 fee plans over HTTP', () => {
  it('BIL-02: a plan with fixed, per-area and per-unit-type lines is created, read and listed with its lines in order', async () => {
    const p = await createProperty(h, a.admin.accessToken, `Plans ${h.ids.next().slice(-6)}`);
    const head = await newHead(p, a.admin.accessToken);
    const flat = await unitType(h, p, a.admin.accessToken, 'Flat', 'flat');
    const plan = await newPlan(p, a.admin.accessToken, [
      { kind: 'fixed', chargeHeadId: head.id, amountMinor: 50000 },
      { kind: 'per_area', chargeHeadId: head.id, ratePerUnitMinor: 350, rateUom: 'sqft' },
      {
        kind: 'per_unit_type',
        chargeHeadId: head.id,
        unitTypeId: flat.id,
        amountMinor: 120000,
      },
    ]);
    expect(plan.lines.map((l: { kind: string }) => l.kind)).toEqual(['fixed', 'per_area', 'per_unit_type']);
    expect(plan.lines.map((l: { sortOrder: number }) => l.sortOrder)).toEqual([1, 2, 3]);
    expect(plan.cycleMatchesProperty).toBe(true);
    const read = await h.get(`/properties/${p}/fee-plans/${plan.id}`, a.admin.accessToken);
    expect(read.status).toBe(200);
    expect(read.body.lines).toHaveLength(3);
    const list = await h.get(`/properties/${p}/fee-plans`, a.admin.accessToken);
    expect(list.body.items.map((x: { id: string }) => x.id)).toContain(plan.id);
  });

  it('OQ-63: a plan on another cycle is stored and reports cycleMatchesProperty false', async () => {
    const p = await createProperty(h, a.admin.accessToken, `Plans ${h.ids.next().slice(-6)}`);
    const head = await newHead(p, a.admin.accessToken);
    const plan = await newPlan(p, a.admin.accessToken, [{ kind: 'fixed', chargeHeadId: head.id, amountMinor: 1 }], {
      cycle: 'quarterly',
    });
    expect(plan).toMatchObject({ cycle: 'quarterly', cycleMatchesProperty: false });
  });

  it('BIL-02: a line naming a head of another property is 400 VALIDATION_FAILED, field named', async () => {
    const other = await createProperty(h, a.admin.accessToken, `Other ${h.ids.next().slice(-6)}`);
    const foreign = await newHead(other, a.admin.accessToken);
    const p = await createProperty(h, a.admin.accessToken, `Plans ${h.ids.next().slice(-6)}`);
    const res = await h.post(`/properties/${p}/fee-plans`, a.admin.accessToken, {
      name: 'Foreign line',
      cycle: 'monthly',
      lines: [{ kind: 'fixed', chargeHeadId: foreign.id, amountMinor: 1 }],
    });
    expect(res.status).toBe(400);
    expect(res.body.error.details?.[0]?.field).toBe('lines[0].chargeHeadId');
  });

  it('BIL-02: a PATCH replaces the lines and bumps the version; a no-op PATCH is 400; a stale one is 409', async () => {
    const p = await createProperty(h, a.admin.accessToken, `Plans ${h.ids.next().slice(-6)}`);
    const head = await newHead(p, a.admin.accessToken);
    const plan = await newPlan(p, a.admin.accessToken, [{ kind: 'fixed', chargeHeadId: head.id, amountMinor: 100 }]);
    const edited = await h.patch(`/properties/${p}/fee-plans/${plan.id}`, a.admin.accessToken, {
      version: 1,
      lines: [{ kind: 'fixed', chargeHeadId: head.id, amountMinor: 200 }],
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(edited.body).toMatchObject({ version: 2 });
    expect(edited.body.lines.map((l: { amountMinor: number }) => l.amountMinor)).toEqual([200]);
    expect((await h.patch(`/properties/${p}/fee-plans/${plan.id}`, a.admin.accessToken, { version: 2 })).status).toBe(
      400,
    );
    const stale = await h.patch(`/properties/${p}/fee-plans/${plan.id}`, a.admin.accessToken, {
      version: 1,
      name: 'X',
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
  });

  it('BIL-02: a plan name is unique among live plans (409 CONFLICT); the cycle filter and include=lines are honoured', async () => {
    const p = await createProperty(h, a.admin.accessToken, `Plans ${h.ids.next().slice(-6)}`);
    const head = await newHead(p, a.admin.accessToken);
    const lines = [{ kind: 'fixed', chargeHeadId: head.id, amountMinor: 1 }];
    const first = await newPlan(p, a.admin.accessToken, lines, { name: 'Standard', cycle: 'yearly' });
    const again = await h.post(`/properties/${p}/fee-plans`, a.admin.accessToken, {
      name: 'STANDARD',
      cycle: 'monthly',
      lines,
    });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('CONFLICT');
    const yearly = await h.get(`/properties/${p}/fee-plans`, a.admin.accessToken, { cycle: 'yearly' });
    expect(yearly.body.items.map((x: { id: string }) => x.id)).toEqual([first.id]);
    const bare = await h.get(`/properties/${p}/fee-plans`, a.admin.accessToken);
    expect(bare.body.items[0].lines).toBeUndefined();
    const withLines = await h.get(`/properties/${p}/fee-plans`, a.admin.accessToken, { include: 'lines' });
    expect(withLines.body.items[0].lines).toHaveLength(1);
  });

  it('BR-ACC-01: a plan read by another tenant is 404 with one denial row; the auditor reads but cannot write', async () => {
    const p = a.p1;
    const head = await newHead(p, a.admin.accessToken);
    const plan = await newPlan(p, a.admin.accessToken, [{ kind: 'fixed', chargeHeadId: head.id, amountMinor: 1 }]);
    const before = await denialsOf(b.admin.userId);
    expect((await h.get(`/properties/${p}/fee-plans/${plan.id}`, b.admin.accessToken)).status).toBe(404);
    expect(await denialsOf(b.admin.userId)).toBe(before + 1);
    expect((await h.get(`/properties/${p}/fee-plans/${plan.id}`, a.auditor.accessToken)).status).toBe(200);
    expect(
      (await h.patch(`/properties/${p}/fee-plans/${plan.id}`, a.auditor.accessToken, { version: 1, name: 'Z' })).status,
    ).toBe(403);
  });
});

describe('BIL-03 fee plan assignments over HTTP', () => {
  let fx: ParkingFixture;
  let p: string;
  let plan: { id: string };
  beforeAll(async () => {
    p = await createProperty(h, a.admin.accessToken, `Assign ${h.ids.next().slice(-6)}`);
    fx = await parkingFixture(h, a.admin.accessToken, p, [
      { name: 'Tower A', floors: 'B1..2', positions: 2, spaces: 2 },
    ]);
    const head = await newHead(p, a.admin.accessToken);
    plan = await newPlan(p, a.admin.accessToken, [{ kind: 'fixed', chargeHeadId: head.id, amountMinor: 1 }]);
  }, 120_000);

  it('BIL-03: a plan is assigned to a unit; a second live assignment of that unit is 409; a delete frees it', async () => {
    const unit = Object.values(fx.flats)[0]!;
    const made = await h.post(`/properties/${p}/fee-plan-assignments`, a.admin.accessToken, {
      feePlanId: plan.id,
      targetType: 'unit',
      targetId: unit,
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body).toMatchObject({ feePlanId: plan.id, targetType: 'unit', targetId: unit, version: 1 });
    const again = await h.post(`/properties/${p}/fee-plan-assignments`, a.admin.accessToken, {
      feePlanId: plan.id,
      targetType: 'unit',
      targetId: unit,
    });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('CONFLICT');
    const gone = await h.req('delete', `/properties/${p}/fee-plan-assignments/${made.body.id}`, {
      token: a.admin.accessToken,
    });
    expect(gone.status).toBe(200);
    const listed = await h.get(`/properties/${p}/fee-plan-assignments`, a.admin.accessToken, {
      targetType: 'unit',
    });
    expect(listed.body.items.map((x: { id: string }) => x.id)).not.toContain(made.body.id);
    const reassigned = await h.post(`/properties/${p}/fee-plan-assignments`, a.admin.accessToken, {
      feePlanId: plan.id,
      targetType: 'unit',
      targetId: unit,
    });
    expect(reassigned.status).toBe(201);
  });

  it('BIL-03: a unit id the property does not hold is 400 VALIDATION_FAILED on targetId', async () => {
    const res = await h.post(`/properties/${p}/fee-plan-assignments`, a.admin.accessToken, {
      feePlanId: plan.id,
      targetType: 'unit',
      targetId: '0196f3a0-1111-7aaa-8bbb-00000000ffff',
    });
    expect(res.status).toBe(400);
    expect(res.body.error.details?.[0]?.field).toBe('targetId');
  });

  it('BIL-03: a structure node or unit type the property does not hold is 404 NOT_FOUND; a held one is accepted', async () => {
    const node = await h.post(`/properties/${p}/fee-plan-assignments`, a.admin.accessToken, {
      feePlanId: plan.id,
      targetType: 'structure_node',
      targetId: '0196f3a0-1111-7aaa-8bbb-00000000fff1',
    });
    expect(node.status).toBe(404);
    expect(node.body.error.code).toBe('NOT_FOUND');
    const type = await h.post(`/properties/${p}/fee-plan-assignments`, a.admin.accessToken, {
      feePlanId: plan.id,
      targetType: 'unit_type',
      targetId: '0196f3a0-1111-7aaa-8bbb-00000000fff2',
    });
    expect(type.status).toBe(404);
    const held = await h.post(`/properties/${p}/fee-plan-assignments`, a.admin.accessToken, {
      feePlanId: plan.id,
      targetType: 'structure_node',
      targetId: fx.towers['Tower A']!,
    });
    expect(held.status, JSON.stringify(held.body)).toBe(201);
    const heldType = await h.post(`/properties/${p}/fee-plan-assignments`, a.admin.accessToken, {
      feePlanId: plan.id,
      targetType: 'unit_type',
      targetId: fx.flatTypeId,
    });
    expect(heldType.status, JSON.stringify(heldType.body)).toBe(201);
  });

  it("BR-ACC-01: a unit type of another property is not this property's: 404 NOT_FOUND (the published type lookup is isolated by property)", async () => {
    const other = await createProperty(h, a.admin.accessToken, `Types ${h.ids.next().slice(-6)}`);
    const foreignType = await unitType(h, other, a.admin.accessToken, 'Villa', 'other');
    const res = await h.post(`/properties/${p}/fee-plan-assignments`, a.admin.accessToken, {
      feePlanId: plan.id,
      targetType: 'unit_type',
      targetId: foreignType.id,
    });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('OQ-64: the property default for members must name the property itself (400 otherwise)', async () => {
    const bad = await h.post(`/properties/${p}/fee-plan-assignments`, a.admin.accessToken, {
      feePlanId: plan.id,
      targetType: 'property_members',
      targetId: '0196f3a0-1111-7aaa-8bbb-00000000fff3',
    });
    expect(bad.status).toBe(400);
    const ok = await h.post(`/properties/${p}/fee-plan-assignments`, a.admin.accessToken, {
      feePlanId: plan.id,
      targetType: 'property_members',
      targetId: p,
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
  });

  it('BR-ACC-01: another tenant deletes an assignment: 404 and one denial row; the front desk cannot assign', async () => {
    const made = await h.post(`/properties/${p}/fee-plan-assignments`, a.admin.accessToken, {
      feePlanId: plan.id,
      targetType: 'unit',
      targetId: Object.values(fx.flats)[1]!,
    });
    expect(made.status).toBe(201);
    const before = await denialsOf(b.admin.userId);
    expect(
      (await h.req('delete', `/properties/${p}/fee-plan-assignments/${made.body.id}`, { token: b.admin.accessToken }))
        .status,
    ).toBe(404);
    expect(await denialsOf(b.admin.userId)).toBe(before + 1);
    expect(
      (
        await h.post(`/properties/${a.p1}/fee-plan-assignments`, a.frontDesk.accessToken, {
          feePlanId: plan.id,
          targetType: 'unit',
          targetId: Object.values(fx.flats)[0],
        })
      ).status,
    ).toBe(403);
  });

  it('BR-ACC-01: an assignment created on property 1 is 404 under property 2 for the path swap, with one denial row', async () => {
    const made = await h.post(`/properties/${p}/fee-plan-assignments`, a.admin.accessToken, {
      feePlanId: plan.id,
      targetType: 'unit',
      targetId: Object.values(fx.flats)[2]!,
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const before = await denialsOf(a.admin.userId);
    const swapped = await h.req('delete', `/properties/${a.p2}/fee-plan-assignments/${made.body.id}`, {
      token: a.admin.accessToken,
    });
    expect(swapped.status).toBe(404);
    expect(await denialsOf(a.admin.userId)).toBe(before + 1);
    const still = await h.get(`/properties/${p}/fee-plan-assignments`, a.admin.accessToken, { targetType: 'unit' });
    expect(still.body.items.map((x: { id: string }) => x.id)).toContain(made.body.id);
  });

  it('ISO: another tenant gets 404 with one denial row on each of the eleven operations', async () => {
    const f = await newPropertyWithFixture();
    const t = b.admin.accessToken;
    const before = await denialsOf(b.admin.userId);
    const results: Array<[string, number]> = [];
    const probe = async (label: string, call: () => Promise<{ status: number }>) =>
      results.push([label, (await call()).status]);
    await probe('listChargeHeads', () => h.get(`/properties/${f.p}/charge-heads`, t));
    await probe('createChargeHead', () => h.post(`/properties/${f.p}/charge-heads`, t, charge()));
    await probe('getChargeHead', () => h.get(`/properties/${f.p}/charge-heads/${f.head.id}`, t));
    await probe('updateChargeHead', () =>
      h.patch(`/properties/${f.p}/charge-heads/${f.head.id}`, t, { version: 1, taxRateBp: 0 }),
    );
    await probe('listFeePlans', () => h.get(`/properties/${f.p}/fee-plans`, t));
    await probe('createFeePlan', () =>
      h.post(`/properties/${f.p}/fee-plans`, t, { name: 'Other', cycle: 'monthly', lines: [fixedLine(f.head.id)] }),
    );
    await probe('getFeePlan', () => h.get(`/properties/${f.p}/fee-plans/${f.plan.id}`, t));
    await probe('updateFeePlan', () =>
      h.patch(`/properties/${f.p}/fee-plans/${f.plan.id}`, t, { version: 1, name: 'Other' }),
    );
    await probe('listFeePlanAssignments', () => h.get(`/properties/${f.p}/fee-plan-assignments`, t));
    await probe('createFeePlanAssignment', () => assign(f.p, t, f.plan.id, 'unit', f.unit));
    await probe('deleteFeePlanAssignment', () => del(f.p, f.assignment, t));
    expect(results.filter(([, status]) => status !== 404)).toEqual([]);
    expect(await denialsOf(b.admin.userId)).toBe(before + 11);
  });

  it("M2: a per-unit-type line naming another property's unit type is 404 NOT_FOUND", async () => {
    const other = await createProperty(h, a.admin.accessToken, `Lines ${h.ids.next().slice(-6)}`);
    const foreignType = await unitType(h, other, a.admin.accessToken, 'Villa', 'other');
    const ownHead = await newHead(p, a.admin.accessToken);
    const res = await h.post(`/properties/${p}/fee-plans`, a.admin.accessToken, {
      name: `Typed ${h.ids.next().slice(-6)}`,
      cycle: 'monthly',
      lines: [{ kind: 'per_unit_type', chargeHeadId: ownHead.id, unitTypeId: foreignType.id, amountMinor: 100 }],
    });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('M2 / M3: a duplicate line of one kind for one head and a zero amount are both 400 VALIDATION_FAILED', async () => {
    const f = await newPropertyWithFixture();
    const dup = await h.post(`/properties/${f.p}/fee-plans`, a.admin.accessToken, {
      name: `Dup ${h.ids.next().slice(-6)}`,
      cycle: 'monthly',
      lines: [fixedLine(f.head.id, 100), fixedLine(f.head.id, 200)],
    });
    expect(dup.status).toBe(400);
    expect(dup.body.error.code).toBe('VALIDATION_FAILED');
    const zero = await h.post(`/properties/${f.p}/fee-plans`, a.admin.accessToken, {
      name: `Zero ${h.ids.next().slice(-6)}`,
      cycle: 'monthly',
      lines: [fixedLine(f.head.id, 0)],
    });
    expect(zero.status).toBe(400);
  });

  it('M1: a letter HSN/SAC on a charge head is 400 VALIDATION_FAILED, the same rule as the invoice line', async () => {
    const p2 = await createProperty(h, a.admin.accessToken, `Hsn ${h.ids.next().slice(-6)}`);
    const res = await h.post(`/properties/${p2}/charge-heads`, a.admin.accessToken, charge({ hsnSac: 'AB1234' }));
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('ORG-07: an assignment on an archived property is 422 PROPERTY_ARCHIVED', async () => {
    const archived = await createProperty(h, a.admin.accessToken, `Gone ${h.ids.next().slice(-6)}`);
    const archive = await h.post(`/properties/${archived}/archive`, a.admin.accessToken, { version: 1 });
    expect(archive.status).toBe(200);
    const res = await h.post(`/properties/${archived}/fee-plan-assignments`, a.admin.accessToken, {
      feePlanId: plan.id,
      targetType: 'unit',
      targetId: Object.values(fx.flats)[0],
    });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('PROPERTY_ARCHIVED');
  });

  it('API-08: the assignment list pages by cursor and filters by feePlanId', async () => {
    const list = await h.get(`/properties/${p}/fee-plan-assignments`, a.admin.accessToken, {
      limit: 1,
      feePlanId: plan.id,
    });
    expect(list.status).toBe(200);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0].feePlanId).toBe(plan.id);
    expect(list.body.pageInfo.nextCursor).toBeTruthy();
  });
});
