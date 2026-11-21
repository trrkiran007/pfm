import {
  authorize,
  err,
  ok,
  type AccessDecision,
  type Actor,
  type DomainError,
  type Permission,
  type Result,
} from '@propsquare/shared-kernel';
import type { AccessDenialLog } from './audit';
import type { RequestMeta } from './request';

/**
 * BR-ACC-01 in one call: authorize, and when the target is out of the actor's scope (NOT_FOUND),
 * record the attempt in the audit log before returning the error.
 */
export async function guard(
  denials: AccessDenialLog,
  actor: Actor,
  permission: Permission,
  target: { tenantId: string; propertyId?: string | null; entityType: string; entityId?: string | null },
  meta: RequestMeta,
): Promise<Result<AccessDecision, DomainError>> {
  const decision = authorize(actor, permission, target);
  if (!decision.ok && decision.error.code === 'NOT_FOUND') {
    await denials.recordDenied({ actor, permission, target, meta });
  }
  return decision;
}

/** Record a not-found lookup (record missing or in another tenant — indistinguishable by design). */
export async function notFoundLogged(
  denials: AccessDenialLog,
  actor: Actor,
  permission: Permission,
  target: { tenantId: string; propertyId?: string | null; entityType: string; entityId?: string | null },
  meta: RequestMeta,
): Promise<Result<never, DomainError>> {
  await denials.recordDenied({ actor, permission, target, meta });
  return err({ code: 'NOT_FOUND', message: 'Not found' });
}

/** The actor's active tenant, or NOT_FOUND when no tenant context is selected (IAM-06). */
export function activeTenant(actor: Actor): Result<string, DomainError> {
  return actor.activeTenantId
    ? ok(actor.activeTenantId)
    : err({ code: 'NOT_FOUND', message: 'Select a tenant context first' });
}
