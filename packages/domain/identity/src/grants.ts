import {
  domainError,
  err,
  ErrorCodes,
  isTenantRole,
  isTenantWideRole,
  ok,
  RoleRank,
  type DomainError,
  type Grant,
  type Result,
  type TenantRole,
} from '@propsquare/shared-kernel';

export type AssignmentStatus = 'active' | 'revoked';

export interface RoleAssignment {
  readonly id: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly role: TenantRole;
  readonly propertyId: string | null;
  readonly status: AssignmentStatus;
  readonly grantedBy: string | null;
}

/** TENANT_ADMIN is tenant-wide (no property); every other role is granted per property. */
export function validateRoleTarget(role: unknown, propertyIds: readonly string[]): Result<TenantRole, DomainError> {
  const issue = (field: string, message: string) =>
    err(domainError(ErrorCodes.VALIDATION_FAILED, 'Validation failed', [{ field, message }]));
  if (!isTenantRole(role)) return issue('role', 'is not a tenant role');
  if (isTenantWideRole(role) && propertyIds.length > 0)
    return issue('propertyIds', 'must be empty for TENANT_ADMIN (all properties)');
  if (!isTenantWideRole(role) && propertyIds.length === 0)
    return issue('propertyIds', 'at least one property is required');
  if (new Set(propertyIds).size !== propertyIds.length) return issue('propertyIds', 'must not repeat');
  return ok(role);
}

/**
 * Section 4 "Staff users and roles": tenant admins grant any tenant role; a property manager grants
 * roles below their own level, only in properties they manage. Anyone else cannot grant.
 * Out-of-scope properties are reported as FORBIDDEN here (the property exists in the actor's tenant).
 */
export function canGrant(
  actorGrants: readonly Grant[],
  tenantId: string,
  role: TenantRole,
  propertyIds: readonly string[],
): Result<true, DomainError> {
  const inTenant = actorGrants.filter((g) => g.tenantId === tenantId);
  if (inTenant.some((g) => g.role === 'TENANT_ADMIN')) return ok(true);
  // IAM-04: consumers are invited by staff holding member:create in those properties (section 4:
  // property manager and front desk), not only by those who can grant staff roles.
  if (role === 'CONSUMER') {
    const canCreateMembers = new Set(
      inTenant.filter((g) => g.role === 'PROPERTY_MANAGER' || g.role === 'FRONT_DESK').map((g) => g.propertyId),
    );
    return propertyIds.length > 0 && propertyIds.every((p) => canCreateMembers.has(p))
      ? ok(true)
      : err(domainError('FORBIDDEN', 'You can only invite residents or members in your properties'));
  }
  const managed = new Set(inTenant.filter((g) => g.role === 'PROPERTY_MANAGER').map((g) => g.propertyId));
  if (managed.size === 0) return err(domainError('FORBIDDEN', 'You cannot grant roles'));
  if (RoleRank[role] >= RoleRank.PROPERTY_MANAGER)
    return err(domainError('FORBIDDEN', 'You can only grant roles below your own level'));
  if (propertyIds.some((p) => !managed.has(p)))
    return err(domainError('FORBIDDEN', 'You can only grant roles in properties you manage'));
  return ok(true);
}

/** Can the actor deactivate this user's assignments (IAM-09)? Same rule as granting their highest role. */
export function canDeactivate(
  actorGrants: readonly Grant[],
  tenantId: string,
  targetAssignments: readonly RoleAssignment[],
): Result<true, DomainError> {
  for (const a of targetAssignments.filter((x) => x.status === 'active')) {
    const r = canGrant(actorGrants, tenantId, a.role, a.propertyId ? [a.propertyId] : []);
    if (!r.ok) return r;
  }
  return ok(true);
}

export const toGrant = (a: RoleAssignment): Grant => ({ role: a.role, tenantId: a.tenantId, propertyId: a.propertyId });

/** Contexts a user can pick after login (IAM-06): one per tenant, with the properties they reach. */
export interface ContextOption {
  readonly tenantId: string;
  readonly tenantWide: boolean;
  readonly propertyIds: readonly string[];
  readonly roles: readonly TenantRole[];
}

export function contextsFrom(assignments: readonly RoleAssignment[]): ContextOption[] {
  const byTenant = new Map<string, RoleAssignment[]>();
  for (const a of assignments.filter((x) => x.status === 'active'))
    byTenant.set(a.tenantId, [...(byTenant.get(a.tenantId) ?? []), a]);
  return [...byTenant.entries()].map(([tenantId, list]) => ({
    tenantId,
    tenantWide: list.some((a) => isTenantWideRole(a.role)),
    propertyIds: [...new Set(list.map((a) => a.propertyId).filter((p): p is string => !!p))],
    roles: [...new Set(list.map((a) => a.role))],
  }));
}

/** IAM-06: is (tenant, property) a context the user may switch to? */
export function canEnterContext(
  options: readonly ContextOption[],
  tenantId: string,
  propertyId: string | null,
): boolean {
  const o = options.find((x) => x.tenantId === tenantId);
  if (!o) return false;
  return propertyId === null || o.tenantWide || o.propertyIds.includes(propertyId);
}

export const isStaffRole = (r: TenantRole): boolean => r !== 'CONSUMER';
