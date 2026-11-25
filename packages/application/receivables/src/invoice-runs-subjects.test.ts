import { describe, expect, it } from 'vitest';
import { DEFAULT_BILLING_SETTINGS, type AssignmentRecord } from '@propsquare/domain-receivables';
import { planRecurringMembers, type PlanningFacts } from './invoice-runs';
import type { FeePlanRow, MemberRef } from './ports';

/** OQ-95 (owner ruling, 2026-11-25): a recurring run's member subjects, decided on the facts only (pure). */

const PLAN: FeePlanRow = {
  id: '0196f3a0-0000-7000-8000-0000000000f1',
  tenantId: '0196f3a0-0000-7000-8000-0000000000t1',
  propertyId: '0196f3a0-0000-7000-8000-0000000000p1',
  name: 'Synthetic maintenance plan',
  cycle: 'monthly',
  version: 1,
  deletedAt: null,
};

const member = (id: string): MemberRef => ({ id, name: `Synthetic member ${id}`, status: 'active' });

const assignment = (
  id: string,
  targetType: AssignmentRecord['targetType'],
  targetId: string,
): AssignmentRecord => ({ id, feePlanId: PLAN.id, targetType, targetId });

/** The facts the member subject selection reads; a plan with one fixed line, nothing else. */
function factsWith(assignments: AssignmentRecord[]): PlanningFacts {
  return {
    occupantOf: new Map(),
    allotmentsOf: new Map(),
    labelOf: new Map(),
    settings: DEFAULT_BILLING_SETTINGS,
    period: null,
    heads: new Map(),
    headValues: new Map(),
    plans: new Map([[PLAN.id, PLAN]]),
    lines: new Map([[PLAN.id, [{ kind: 'fixed', chargeHeadId: 'head-1', amountMinor: 1000n }]]]),
    assignments,
    assignmentRows: assignments,
    accountOf: new Map(),
    invoiced: new Set(),
  } as unknown as PlanningFacts;
}

describe('OQ-95: a member with no plan is not a run subject', () => {
  it('OQ-95: a member with neither an individual assignment nor a property default gives no item and no exception', () => {
    const items = planRecurringMembers([member('m-none')], factsWith([]), new Set());
    expect(items).toEqual([]);
  });

  it('OQ-95: a member under the property default is a run subject', () => {
    const items = planRecurringMembers(
      [member('m-default')],
      factsWith([assignment('a-default', 'property_members', '')]),
      new Set(),
    );
    expect(items.map((i) => i.subjectId)).toEqual(['m-default']);
  });

  it('OQ-95: a member with an individual assignment is a run subject even with no property default', () => {
    const items = planRecurringMembers(
      [member('m-own')],
      factsWith([assignment('a-own', 'member', 'm-own')]),
      new Set(),
    );
    expect(items.map((i) => i.subjectId)).toEqual(['m-own']);
  });

  it('OQ-95: among members, only the planned ones become items; an unplanned member is left out, the others are unchanged', () => {
    const items = planRecurringMembers(
      [member('m-none'), member('m-own')],
      factsWith([assignment('a-own', 'member', 'm-own')]),
      new Set(),
    );
    expect(items.map((i) => i.subjectId)).toEqual(['m-own']);
  });
});
