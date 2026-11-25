/**
 * BR-BIL-02 / BIL-03 plan resolution (pure, deterministic). Order: an individual assignment (unit or member), then the
 * nearest ancestor structure node, then the unit type; members only: then the property default for members (OQ-64).
 * A subject with no applicable assignment has no plan: an exception with a stable code, never a silent zero.
 * `fee_plan_assignment` is the only authority (OQ-65): nothing reads the registry's unit-type default.
 */

export const ASSIGNMENT_TARGETS = ['unit', 'structure_node', 'unit_type', 'member', 'property_members'] as const;
export type AssignmentTarget = (typeof ASSIGNMENT_TARGETS)[number];

/** A live assignment. The property default for members has target `property_members` and target id = the property id. */
export interface AssignmentRecord {
  readonly id: string;
  readonly feePlanId: string;
  readonly targetType: AssignmentTarget;
  readonly targetId: string;
}

export type ResolutionSubject =
  | {
      readonly kind: 'unit';
      readonly unitId: string;
      readonly unitTypeId: string;
      /** Ancestor node ids from the root down to the unit's own node (inclusive), as property-registry publishes them. */
      readonly ancestry: readonly string[];
    }
  | { readonly kind: 'member'; readonly memberId: string };

export type ResolutionSource = 'individual' | 'structure_node' | 'unit_type' | 'property_default';

export type Resolution =
  | { readonly ok: true; readonly assignmentId: string; readonly feePlanId: string; readonly source: ResolutionSource }
  | { readonly ok: false; readonly code: 'NO_FEE_PLAN' };

const subjectKey = (s: ResolutionSubject): string => (s.kind === 'unit' ? `unit:${s.unitId}` : `member:${s.memberId}`);

type Index = ReadonlyMap<string, AssignmentRecord>;

function indexOf(assignments: readonly AssignmentRecord[]): Index {
  const map = new Map<string, AssignmentRecord>();
  for (const a of assignments) map.set(`${a.targetType}:${a.targetId}`, a);
  return map;
}

function resolveWith(
  subject: ResolutionSubject,
  index: Index,
  defaultForMembers: AssignmentRecord | undefined,
): Resolution {
  const hit = (type: AssignmentTarget, id: string) => index.get(`${type}:${id}`);
  const found = (a: AssignmentRecord, source: ResolutionSource): Resolution => ({
    ok: true,
    assignmentId: a.id,
    feePlanId: a.feePlanId,
    source,
  });
  if (subject.kind === 'member') {
    const own = hit('member', subject.memberId);
    if (own) return found(own, 'individual');
    if (defaultForMembers) return found(defaultForMembers, 'property_default');
    return { ok: false, code: 'NO_FEE_PLAN' };
  }
  const individual = hit('unit', subject.unitId);
  if (individual) return found(individual, 'individual');
  for (let i = subject.ancestry.length - 1; i >= 0; i--) {
    const node = hit('structure_node', subject.ancestry[i] as string);
    if (node) return found(node, 'structure_node');
  }
  const type = hit('unit_type', subject.unitTypeId);
  if (type) return found(type, 'unit_type');
  return { ok: false, code: 'NO_FEE_PLAN' };
}

const defaultFor = (assignments: readonly AssignmentRecord[]): AssignmentRecord | undefined =>
  assignments.find((a) => a.targetType === 'property_members');

/** Resolves one subject. */
export function resolvePlan(subject: ResolutionSubject, assignments: readonly AssignmentRecord[]): Resolution {
  return resolveWith(subject, indexOf(assignments), defaultFor(assignments));
}

/** Resolves many subjects in one pass over the assignments (CLAUDE.md section 4: no per-subject lookups). */
export function resolvePlans(
  subjects: readonly ResolutionSubject[],
  assignments: readonly AssignmentRecord[],
): Map<string, Resolution> {
  const index = indexOf(assignments);
  const fallback = defaultFor(assignments);
  const results = new Map<string, Resolution>();
  for (const s of subjects) results.set(subjectKey(s), resolveWith(s, index, fallback));
  return results;
}
