import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { ASSIGNMENT_TARGETS, type AssignmentTarget } from './resolution';

/**
 * BIL-03 assignment targets (pure). A fee plan is assigned to a unit, a structure node, a unit type, a member, or the
 * property default for members (OQ-64). The property default's target id is the property id, so the one-live-assignment
 * rule (one per target) holds for it too.
 */
export interface AssignmentValues {
  readonly targetType: AssignmentTarget;
  readonly targetId: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function assignmentValues(
  input: { readonly targetType: unknown; readonly targetId: unknown },
  propertyId: string,
): Result<AssignmentValues, DomainError> {
  const bad = (field: string, message: string) =>
    err(domainError('VALIDATION_FAILED', 'Validation failed', [{ field, message }]));
  if (typeof input.targetType !== 'string' || !(ASSIGNMENT_TARGETS as readonly string[]).includes(input.targetType))
    return bad('targetType', 'must be unit, structure_node, unit_type, member or property_members');
  if (typeof input.targetId !== 'string' || !UUID.test(input.targetId)) return bad('targetId', 'must be an id');
  // C7: ids are compared without case; the stored form is lower case.
  const targetId = input.targetId.toLowerCase();
  const targetType = input.targetType as AssignmentTarget;
  if (targetType === 'property_members' && targetId !== propertyId.toLowerCase())
    return bad('targetId', 'the property default for members is the property itself');
  return ok({ targetType, targetId });
}
