import { activeTenant, AppErrorCodes, guard, notFoundLogged, type RequestMeta } from '@propsquare/application-kernel';
import {
  domainError,
  err,
  ok,
  type Actor,
  type DomainError,
  type Permission,
  type Result,
} from '@propsquare/shared-kernel';
import type { R, ResidencyDeps, ResidencyTx } from './ports';

/**
 * Authorisation and transaction scope shared by the residency use cases (BR-ACC-01: every method authorises
 * before touching data; out-of-scope records are audited 404s).
 */

/** Staff authorisation: property-scoped grant, property exists, ORG-04 module enabled. Returns the tenant id. */
export async function staffAccess(
  d: ResidencyDeps,
  actor: Actor,
  propertyId: string,
  permission: Permission,
  meta: RequestMeta,
  entityType: string,
  entityId: string | null = null,
): R<string> {
  const tid = activeTenant(actor);
  if (!tid.ok) return tid;
  const target = { tenantId: tid.value, propertyId, entityType, entityId };
  const g = await guard(d.denials, actor, permission, target, meta);
  if (!g.ok) return g;
  // Qualified grants (CONSUMER `RU own_profile`) never reach staff member records.
  if (!g.value.unrestricted)
    return err(domainError(AppErrorCodes.FORBIDDEN, 'You do not have permission for this action', [{ permission }]));
  if (!(await d.properties.find(tid.value, propertyId)))
    return notFoundLogged(d.denials, actor, permission, target, meta);
  if (!(await d.modules.isEnabled(tid.value, propertyId, 'members')))
    return err(
      domainError(AppErrorCodes.MODULE_DISABLED, 'The members module is not enabled for this property', [
        { module: 'members' },
      ]),
    );
  return ok(tid.value);
}

/** Consumer authorisation: the user's own profile or own units in the active tenant (IAM-05, BR-ACC-02). */
export async function consumerAccess(
  d: ResidencyDeps,
  actor: Actor,
  permission: Permission,
  meta: RequestMeta,
): R<string> {
  const tid = activeTenant(actor);
  if (!tid.ok) return tid;
  const g = await guard(d.denials, actor, permission, { tenantId: tid.value, entityType: 'member' }, meta);
  if (!g.ok) return g;
  return ok(tid.value);
}

/** M7: does the property fall within the properties a grant scope allows (null = all properties of the tenant)? */
export function inProperties(allowed: readonly string[] | null, propertyId: string): boolean {
  return allowed === null || allowed.includes(propertyId);
}

export function readIn<T>(
  d: ResidencyDeps,
  tenantId: string,
  propertyId: string,
  actor: Actor,
  fn: (tx: ResidencyTx) => Promise<T>,
): Promise<T> {
  return d.uow.run({ tenantId, propertyId, userId: actor.userId }, fn);
}

export function writeIn<T>(
  d: ResidencyDeps,
  tenantId: string,
  propertyId: string,
  actor: Actor,
  fn: (tx: ResidencyTx) => Promise<Result<T, DomainError>>,
  tenantWide = false,
): Promise<Result<T, DomainError>> {
  return d.uow.run({ tenantId, propertyId, userId: actor.userId, tenantWide }, fn);
}

/** Records a not-found answer for a record that is missing or out of scope (BR-ACC-01). */
export function notFoundFor(
  d: ResidencyDeps,
  actor: Actor,
  permission: Permission,
  tenantId: string,
  propertyId: string,
  entityType: string,
  entityId: string,
  meta: RequestMeta,
): Promise<Result<never, DomainError>> {
  return notFoundLogged(
    d.denials,
    actor,
    permission,
    { tenantId, propertyId, entityType, entityId: entityId || null },
    meta,
  );
}
