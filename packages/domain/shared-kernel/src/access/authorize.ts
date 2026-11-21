import { domainError, type DomainError } from '../domain-error';
import { err, ok, type Result } from '../result';
import { roleHasPermission, type Permission, type PlatformPermission, type Qualifier } from './permissions';
import { isTenantWideRole, type TenantRole } from './roles';

/** One role a user holds in a tenant; propertyId null = tenant-wide (TENANT_ADMIN). */
export interface Grant {
  readonly role: TenantRole;
  readonly tenantId: string;
  readonly propertyId: string | null;
}

/**
 * The authenticated principal of a request, resolved from an active session (ADR-0013). Grants are
 * loaded per request, never taken from the token (ADR-0012).
 */
export interface Actor {
  readonly userId: string;
  readonly sessionId: string;
  readonly isPlatformAdmin: boolean;
  /** Active context chosen at login or by switching (IAM-06). */
  readonly activeTenantId: string | null;
  readonly activePropertyId: string | null;
  /** Grants in the active tenant only. */
  readonly grants: readonly Grant[];
}

export interface AccessTarget {
  readonly tenantId: string;
  /** Omit for tenant-level resources (tenant profile, staff list across the tenant). */
  readonly propertyId?: string | null;
}

export interface AccessDecision {
  readonly role: TenantRole;
  /** Qualifiers of the matching grants; empty set = unrestricted for this permission. */
  readonly qualifiers: ReadonlySet<Qualifier>;
  readonly unrestricted: boolean;
}

export const AccessErrorCodes = {
  NOT_FOUND: 'NOT_FOUND',
  FORBIDDEN: 'FORBIDDEN',
} as const;

const notFound = (): DomainError => domainError(AccessErrorCodes.NOT_FOUND, 'Not found');
const forbidden = (permission: string): DomainError =>
  domainError(AccessErrorCodes.FORBIDDEN, 'You do not have permission for this action', [{ permission }]);

/** Grants of the actor that cover the target's tenant and property. */
export function coveringGrants(actor: Actor, target: AccessTarget): Grant[] {
  if (actor.activeTenantId === null || actor.activeTenantId !== target.tenantId) return [];
  const inTenant = actor.grants.filter((g) => g.tenantId === target.tenantId);
  if (target.propertyId == null) return inTenant;
  return inTenant.filter(
    (g) => (isTenantWideRole(g.role) && g.propertyId === null) || g.propertyId === target.propertyId,
  );
}

/**
 * BR-ACC-01: a request is authorised only if the user holds a role with the permission in the
 * tenant and property of the target. Out of scope → NOT_FOUND (indistinguishable from a missing
 * record; the caller audits the attempt). In scope without the permission → FORBIDDEN.
 * If several grants match, the least restricted one wins (no qualifier beats any qualifier).
 */
export function authorize(
  actor: Actor,
  permission: Permission,
  target: AccessTarget,
): Result<AccessDecision, DomainError> {
  const covering = coveringGrants(actor, target);
  if (covering.length === 0) return err(notFound());
  const matches = covering
    .map((g) => ({ role: g.role, grant: roleHasPermission(g.role, permission) }))
    .filter((m): m is { role: TenantRole; grant: NonNullable<typeof m.grant> } => m.grant !== undefined);
  if (matches.length === 0) return err(forbidden(permission));
  const unrestricted = matches.find((m) => m.grant.qualifier === null);
  if (unrestricted) return ok({ role: unrestricted.role, qualifiers: new Set(), unrestricted: true });
  const first = matches[0] as (typeof matches)[number];
  return ok({
    role: first.role,
    qualifiers: new Set(matches.map((m) => m.grant.qualifier as Qualifier)),
    unrestricted: false,
  });
}

/** Platform console permissions (ADM-05). Non-admins get NOT_FOUND so the console is not discoverable. */
export function authorizePlatform(actor: Actor, _permission: PlatformPermission): Result<true, DomainError> {
  return actor.isPlatformAdmin ? ok(true) : err(notFound());
}

/** Is the actor allowed to read the target property at all (any grant covering it)? */
export const canSeeProperty = (actor: Actor, tenantId: string, propertyId: string): boolean =>
  coveringGrants(actor, { tenantId, propertyId }).length > 0;
