import { activeTenant, guard, notFoundLogged, type RequestMeta } from '@propsquare/application-kernel';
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
import type { BookingsDeps, R } from './ports';

/** The property a request works in: tenant, timezone for booking times, and whether the actor manages the catalogue. */
export interface Entered {
  readonly tenantId: string;
  readonly timezone: string;
  /** Staff (amenity:update) see hidden amenities and every status; consumers see bookable amenities only. */
  readonly staff: boolean;
  /** I6 slice 2 (OQ-20): a residential property with units (a booking, and its account, is then the unit's). */
  readonly hasUnits: boolean;
}

/**
 * BR-ACC-01 for one property: authorise (out of scope is an audited NOT_FOUND), then the property must exist in
 * the tenant, then its module must be enabled (ORG-04). Qualified grants (CONSUMER `own`) are not used by the
 * catalogue and slot reads of I3; booking actions that need them arrive with the booking core (slice 3).
 */
export async function enter(
  d: BookingsDeps,
  actor: Actor,
  propertyId: string,
  permission: Permission,
  meta: RequestMeta,
  entity: { readonly type: string; readonly id?: string | null },
  module: 'amenities' | 'booking',
): R<Entered> {
  const tid = activeTenant(actor);
  if (!tid.ok) return tid;
  const target = { tenantId: tid.value, propertyId, entityType: entity.type, entityId: entity.id ?? null };
  const g = await guard(d.denials, actor, permission, target, meta);
  if (!g.ok) return g;
  if (!g.value.unrestricted) {
    return err(domainError('FORBIDDEN', 'You do not have permission for this action', [{ permission }]));
  }
  const property = await d.properties.find(tid.value, propertyId);
  if (!property) return notFoundLogged(d.denials, actor, permission, target, meta);
  if (!(await d.modules.isEnabled(tid.value, propertyId, module))) {
    return err(domainError('MODULE_DISABLED', `The ${module} module is not enabled for this property`, [{ module }]));
  }
  const seen = authorize(actor, 'amenity:read', { tenantId: tid.value, propertyId });
  const staff = seen.ok && seen.value.role !== 'CONSUMER';
  return ok({ tenantId: tid.value, timezone: property.timezone, staff, hasUnits: property.hasUnits });
}

/** A missing or out-of-scope record: answered as NOT_FOUND and recorded as an access attempt (BR-ACC-01). */
export function notFoundAudited(
  d: BookingsDeps,
  actor: Actor,
  permission: Permission,
  e: Entered,
  propertyId: string,
  entity: { readonly type: string; readonly id: string },
  meta: RequestMeta,
): Promise<Result<never, DomainError>> {
  return notFoundLogged(
    d.denials,
    actor,
    permission,
    { tenantId: e.tenantId, propertyId, entityType: entity.type, entityId: entity.id },
    meta,
  );
}

/** The record a denial refers to (identifiers only). */
export interface DenialTarget {
  readonly type: string;
  readonly id: string;
}

/** Inside a unit of work: marks the denial and answers NOT_FOUND; the caller's transaction then rolls back or commits. */
export type Deny = (target: DenialTarget) => Result<never, DomainError>;

/**
 * B2: a denial found inside a unit of work is audited only after the transaction has closed. Recording it inside
 * the transaction would take a second pool connection while the first is held, and with the pool saturated every
 * request waits for a connection that none of them can release.
 */
export async function auditDenialAfter<T>(
  d: BookingsDeps,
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
    return err(notFound());
  });
  return slot.target ? notFoundAudited(d, actor, permission, e, propertyId, slot.target, meta) : result;
}

export const notFound = (): DomainError => domainError('NOT_FOUND', 'Not found');
export const invalidState = (message: string, details?: Record<string, unknown>[]): DomainError =>
  domainError('INVALID_STATE', message, details);
export const versionConflict = (): DomainError =>
  domainError('VERSION_CONFLICT', 'The record was changed by someone else; reload and retry');

/** The property a booking request works in. `own` is set for a consumer whose grant is qualified `own` (I3 bookings). */
export interface BookingEntered extends Entered {
  readonly own: boolean;
  readonly hasUnits: boolean;
}

/**
 * BR-ACC-01 for booking requests. Like `enter`, but the permission may be qualified `own` (CONSUMER: CRD own,
 * section 4): the caller then sees only its own member's bookings and books only its own units. Authorisation,
 * property existence and the `booking` module are checked in that order.
 */
export async function enterBooking(
  d: BookingsDeps,
  actor: Actor,
  propertyId: string,
  permission: Permission,
  meta: RequestMeta,
  entity: { readonly type: string; readonly id?: string | null },
): R<BookingEntered> {
  const tid = activeTenant(actor);
  if (!tid.ok) return tid;
  const target = { tenantId: tid.value, propertyId, entityType: entity.type, entityId: entity.id ?? null };
  const g = await guard(d.denials, actor, permission, target, meta);
  if (!g.ok) return g;
  const property = await d.properties.find(tid.value, propertyId);
  if (!property) return notFoundLogged(d.denials, actor, permission, target, meta);
  if (!(await d.modules.isEnabled(tid.value, propertyId, 'booking'))) {
    return err(
      domainError('MODULE_DISABLED', 'The booking module is not enabled for this property', [{ module: 'booking' }]),
    );
  }
  const unrestricted = g.value.unrestricted;
  return ok({
    tenantId: tid.value,
    timezone: property.timezone,
    staff: unrestricted,
    own: !unrestricted,
    hasUnits: property.hasUnits,
  });
}
