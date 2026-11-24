import type { Actor } from '@propsquare/shared-kernel';
import type { RequestMeta } from './request';

export type ActorKind = 'user' | 'system' | 'platform_admin' | 'anonymous';

/**
 * One audit record (ADM-01, ADR-0014). `action` is `<context>.<entity>.<verb>`, e.g.
 * `tenancy.property.created`. Field names listed in `pii.fields` are encrypted under the data
 * subject's key wherever they appear at the top level of `before`/`after`.
 */
export interface AuditEntry {
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string | null;
  readonly tenantId: string | null;
  readonly propertyId: string | null;
  readonly actorUserId: string | null;
  readonly actorKind: ActorKind;
  readonly meta: RequestMeta;
  readonly before?: Readonly<Record<string, unknown>> | null;
  readonly after?: Readonly<Record<string, unknown>> | null;
  readonly pii?: { readonly subjectId: string; readonly fields: readonly string[] } | null;
}

/** Port: append an audit record in the caller's transaction. */
export interface AuditRecorder {
  record(entry: AuditEntry): Promise<void>;
}

/**
 * R3 (I4 slice 5): the actor of the scheduler's planning and posting, which no person performs. Its audit rows carry the
 * `system` actor kind (audit.audit_log CHECK), never a person's id.
 */
export const SYSTEM_ACTOR_ID = '00000000-0000-7000-8000-000000000001';

/** Convenience for use cases acting on behalf of an authenticated actor. */
export function auditBy(
  actor: Actor | null,
  meta: RequestMeta,
): Pick<AuditEntry, 'actorUserId' | 'actorKind' | 'meta'> {
  if (!actor) return { actorUserId: null, actorKind: 'anonymous', meta };
  return {
    actorUserId: actor.userId,
    actorKind:
      actor.userId === SYSTEM_ACTOR_ID
        ? 'system'
        : actor.isPlatformAdmin && actor.activeTenantId === null
          ? 'platform_admin'
          : 'user',
    meta,
  };
}

/**
 * Port: record a denied access attempt (BR-ACC-01) in its own transaction, because the request that
 * triggered it fails and rolls back.
 */
export interface AccessDenialLog {
  recordDenied(input: {
    actor: Actor;
    permission: string;
    target: { tenantId: string; propertyId?: string | null; entityType: string; entityId?: string | null };
    meta: RequestMeta;
  }): Promise<void>;
}
