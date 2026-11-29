import { activeTenant, AppErrorCodes, guard, notFoundLogged, type RequestMeta } from '@propsquare/application-kernel';
import {
  authorize,
  domainError,
  err,
  ok,
  type Actor,
  type DomainError,
  type Permission,
  type Result,
} from '@propsquare/shared-kernel';
import { abort } from '@propsquare/application-kernel';
import type { ReceivablesDeps, R } from './ports';

/** The property a request works in: tenant, its timezone (document dates, BR-MNY-06) and whether the actor is tenant admin. */
export interface Entered {
  readonly tenantId: string;
  readonly timezone: string;
  /** OQ-73: collecting-entity writes need the tenant administrator role, not only the permission. */
  readonly isTenantAdmin: boolean;
  /** Whether the permission was granted without a qualifier (OQ-168: else the use case narrows to the qualifier's scope). */
  readonly unrestricted: boolean;
}

/**
 * BR-ACC-01 for one property: authorise (out of scope is an audited NOT_FOUND), then the property must exist in the
 * tenant, then its billing module must be enabled (ORG-04). A denial found inside a transaction is audited after it
 * closes (see `auditDenialAfter`).
 */
export async function enter(
  d: ReceivablesDeps,
  actor: Actor,
  propertyId: string,
  permission: Permission,
  meta: RequestMeta,
  entity: { readonly type: string; readonly id?: string | null },
  scope: 'unrestricted' | 'own' | 'cash_within_limit' | 'own_collections' = 'unrestricted',
): R<Entered> {
  const tid = activeTenant(actor);
  if (!tid.ok) return tid;
  const target = { tenantId: tid.value, propertyId, entityType: entity.type, entityId: entity.id ?? null };
  const g = await guard(d.denials, actor, permission, target, meta);
  if (!g.ok) return g;
  // BR-ACC-02: a consumer's grant is 'own' (only their units and memberships); the use case decides which records those are.
  // I5 slice 2 (OQ-105): front desk's grant on offline payments is 'cash_within_limit'; the use case enforces cash only and
  // sends cash above the limit to an accountant (BR-PAY-07).
  const admitted =
    g.value.unrestricted ||
    (scope === 'own' && g.value.qualifiers.has('own')) ||
    (scope === 'cash_within_limit' && g.value.qualifiers.has('cash_within_limit')) ||
    // I5 slice 7 fix (OQ-168): front desk reads the daily collection summary of its own collections only.
    (scope === 'own_collections' && g.value.qualifiers.has('own_collections'));
  if (!admitted) {
    return err(domainError('FORBIDDEN', 'You do not have permission for this action', [{ permission }]));
  }
  const property = await d.properties.find(tid.value, propertyId);
  if (!property) return notFoundLogged(d.denials, actor, permission, target, meta);
  if (!(await d.modules.isEnabled(tid.value, propertyId, 'billing'))) {
    return err(
      domainError('MODULE_DISABLED', 'The billing module is not enabled for this property', [{ module: 'billing' }]),
    );
  }
  // D1 / ORG-07: an archived property is read-only. Every receivables write names a permission other than a ':read'
  // permission, so the refusal happens here, before any transaction opens (tenancy owns the status).
  if (!permission.endsWith(':read') && property.archived)
    return err(domainError(AppErrorCodes.PROPERTY_ARCHIVED, 'Archived properties are read-only', [{ propertyId }]));
  const isTenantAdmin = actor.grants.some((x) => x.tenantId === tid.value && x.role === 'TENANT_ADMIN');
  return ok({ tenantId: tid.value, timezone: property.timezone, isTenantAdmin, unrestricted: g.value.unrestricted });
}

/** OQ-73: only the tenant administrator changes the collecting entity. */
export function requireTenantAdmin(e: Entered, permission: Permission): Result<true, DomainError> {
  if (e.isTenantAdmin) return ok(true);
  return err(domainError('FORBIDDEN', 'Only the tenant administrator changes the collecting entity', [{ permission }]));
}

export const notFound = (): DomainError => domainError('NOT_FOUND', 'Not found');
export const invalidState = (message: string): DomainError => domainError('INVALID_STATE', message);
export const versionConflict = (): DomainError =>
  domainError('VERSION_CONFLICT', 'The record was changed by someone else; reload and retry');

/** The record a denial refers to (identifiers only). */
export interface DenialTarget {
  readonly type: string;
  readonly id: string;
}
/** Inside a unit of work a denial aborts the transaction (nothing written), and is then audited after it closes. */
export type Deny = (target: DenialTarget) => never;

/**
 * A denial found inside a unit of work is audited only after the transaction has closed (see the bookings context:
 * recording it inside the transaction would take a second pool connection while the first is held).
 */
export async function auditDenialAfter<T>(
  d: ReceivablesDeps,
  actor: Actor,
  permission: Permission,
  e: Entered,
  propertyId: string,
  meta: RequestMeta,
  body: (deny: Deny) => Promise<Result<T, DomainError>>,
): Promise<Result<T, DomainError>> {
  const slot: { target: DenialTarget | null } = { target: null };
  const result = await body((target) => {
    slot.target = target;
    return abort(notFound());
  });
  if (!slot.target) return result;
  const { target } = slot;
  return notFoundLogged(
    d.denials,
    actor,
    permission,
    { tenantId: e.tenantId, propertyId, entityType: target.type, entityId: target.id },
    meta,
  );
}

/** Read-only checks: authorisation and scope are the same as for writes; no transaction is opened here. */
export const canRead = (actor: Actor, tenantId: string, propertyId: string): boolean =>
  authorize(actor, 'billing_setup:read', { tenantId, propertyId }).ok;
