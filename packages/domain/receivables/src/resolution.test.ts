import { describe, expect, it } from 'vitest';
import { resolvePlan, resolvePlans, type AssignmentRecord, type ResolutionSubject } from './resolution';

const PROPERTY = '0190f0a0-0000-7000-8000-0000000000aa';
const UNIT = '0190f0a0-0000-7000-8000-000000000101';
const TYPE = '0190f0a0-0000-7000-8000-000000000201';
const ROOT = '0190f0a0-0000-7000-8000-000000000301';
const TOWER = '0190f0a0-0000-7000-8000-000000000302';
const FLOOR = '0190f0a0-0000-7000-8000-000000000303';
const MEMBER = '0190f0a0-0000-7000-8000-000000000401';

let n = 0;
const a = (
  targetType: AssignmentRecord['targetType'],
  targetId: string,
  feePlanId: string,
): AssignmentRecord => ({ id: `0190f0a0-0000-7000-8000-${String(900 + ++n).padStart(12, '0')}`, feePlanId, targetType, targetId });

const PLAN_INDIVIDUAL = '0190f0a0-0000-7000-8000-0000000009a1';
const PLAN_NODE = '0190f0a0-0000-7000-8000-0000000009a2';
const PLAN_TYPE = '0190f0a0-0000-7000-8000-0000000009a3';
const PLAN_DEFAULT = '0190f0a0-0000-7000-8000-0000000009a4';
const PLAN_MEMBER = '0190f0a0-0000-7000-8000-0000000009a5';

const unit = (ancestry: string[] = [ROOT, TOWER, FLOOR]): ResolutionSubject => ({
  kind: 'unit',
  unitId: UNIT,
  unitTypeId: TYPE,
  ancestry,
});
const member: ResolutionSubject = { kind: 'member', memberId: MEMBER };

describe('BR-BIL-02 plan resolution: individual, then nearest ancestor node, then unit type', () => {
  it('BR-BIL-02: an individual unit assignment wins over every node and unit-type assignment', () => {
    const assignments = [
      a('unit_type', TYPE, PLAN_TYPE),
      a('structure_node', FLOOR, PLAN_NODE),
      a('unit', UNIT, PLAN_INDIVIDUAL),
    ];
    const r = resolvePlan(unit(), assignments);
    expect(r).toMatchObject({ ok: true, feePlanId: PLAN_INDIVIDUAL, source: 'individual' });
  });

  it('BR-BIL-02: the nearest ancestor node wins over a higher node (depth table)', () => {
    const cases: [string[], string, string][] = [
      // [assigned nodes, the node that must win, label]
      [[ROOT], ROOT, 'root only (depth 1)'],
      [[ROOT, TOWER], TOWER, 'tower beats root (depth 2)'],
      [[ROOT, TOWER, FLOOR], FLOOR, 'floor beats tower and root (depth 3)'],
    ];
    for (const [nodes, winner] of cases) {
      const assignments = nodes.map((node) => a('structure_node', node, node === winner ? PLAN_NODE : PLAN_DEFAULT));
      const r = resolvePlan(unit(), assignments);
      expect(r, `nodes ${nodes.length}`).toMatchObject({ ok: true, source: 'structure_node', feePlanId: PLAN_NODE });
      if (r.ok) expect(assignments.find((x) => x.feePlanId === r.feePlanId)?.targetId).toBe(winner);
    }
  });

  it('BR-BIL-02: a node that is not an ancestor of the unit does not apply', () => {
    const other = '0190f0a0-0000-7000-8000-000000000399';
    expect(resolvePlan(unit(), [a('structure_node', other, PLAN_NODE)])).toEqual({ ok: false, code: 'NO_FEE_PLAN' });
  });

  it('BR-BIL-02: the unit type applies when no individual or node assignment does', () => {
    const r = resolvePlan(unit(), [a('unit_type', TYPE, PLAN_TYPE)]);
    expect(r).toMatchObject({ ok: true, source: 'unit_type', feePlanId: PLAN_TYPE });
  });

  it('BR-BIL-02: a node assignment beats the unit type', () => {
    const r = resolvePlan(unit(), [a('unit_type', TYPE, PLAN_TYPE), a('structure_node', TOWER, PLAN_NODE)]);
    expect(r).toMatchObject({ ok: true, source: 'structure_node', feePlanId: PLAN_NODE });
  });

  it('BR-BIL-02: a unit with no applicable assignment has no plan (an exception, stable code)', () => {
    expect(resolvePlan(unit(), [])).toEqual({ ok: false, code: 'NO_FEE_PLAN' });
  });

  it('BR-BIL-02: the property default for members never applies to a unit', () => {
    expect(resolvePlan(unit(), [a('property_members', PROPERTY, PLAN_DEFAULT)])).toEqual({
      ok: false,
      code: 'NO_FEE_PLAN',
    });
  });

  it('BR-BIL-02: a unit assignment never applies to a member id of the same value', () => {
    expect(resolvePlan(member, [a('unit', MEMBER, PLAN_INDIVIDUAL)])).toEqual({ ok: false, code: 'NO_FEE_PLAN' });
  });
});

describe('OQ-64 member resolution: individual member, then the property default; no unit rules apply', () => {
  it('OQ-64: an individual member assignment wins over the property default', () => {
    const r = resolvePlan(member, [a('property_members', PROPERTY, PLAN_DEFAULT), a('member', MEMBER, PLAN_MEMBER)]);
    expect(r).toMatchObject({ ok: true, source: 'individual', feePlanId: PLAN_MEMBER });
  });

  it('OQ-64: the property default applies to a member with no individual assignment', () => {
    const r = resolvePlan(member, [a('property_members', PROPERTY, PLAN_DEFAULT), a('unit_type', TYPE, PLAN_TYPE)]);
    expect(r).toMatchObject({ ok: true, source: 'property_default', feePlanId: PLAN_DEFAULT });
  });

  it('OQ-64: a member with no assignment and no property default has no plan', () => {
    expect(resolvePlan(member, [a('unit_type', TYPE, PLAN_TYPE)])).toEqual({ ok: false, code: 'NO_FEE_PLAN' });
  });
});

describe('BR-BIL-02 batched resolution: many subjects in one pass', () => {
  it('BR-BIL-02: 200 units resolve in one pass with the same precedence as one by one', () => {
    const assignments = [a('unit_type', TYPE, PLAN_TYPE), a('structure_node', TOWER, PLAN_NODE)];
    const subjects: ResolutionSubject[] = Array.from({ length: 200 }, (_, i) => ({
      kind: 'unit' as const,
      unitId: `0190f0a0-0000-7000-8000-${String(5000 + i).padStart(12, '0')}`,
      unitTypeId: TYPE,
      ancestry: i % 2 === 0 ? [ROOT, TOWER] : [ROOT],
    }));
    const results = resolvePlans(subjects, assignments);
    expect(results.size).toBe(200);
    const withNode = subjects.filter((s) => s.kind === 'unit' && s.ancestry.includes(TOWER)).length;
    const sources = [...results.values()].map((r) => (r.ok ? r.source : 'none'));
    expect(sources.filter((s) => s === 'structure_node')).toHaveLength(withNode);
    expect(sources.filter((s) => s === 'unit_type')).toHaveLength(200 - withNode);
  });
});
