import { domainError, err, type DomainError, type Result } from '@propsquare/shared-kernel';

/** ADR-0013 lifetimes. */
export const SESSION_POLICY = {
  accessTokenTtlSeconds: 15 * 60,
  refreshSlidingMs: 30 * 24 * 3600_000,
  absoluteMs: 90 * 24 * 3600_000,
} as const;

export type SessionStatus = 'active' | 'revoked';
export type RevokeReason =
  | 'logout'
  | 'logout_all'
  | 'reuse_detected'
  | 'deactivated'
  | 'password_changed'
  | 'device_signed_out'
  | 'session_signed_out'
  | 'expired';

/** One sign-in on one device (IAM-07, API-02). Its refresh tokens rotate; the session id is stable. */
export interface Session {
  readonly id: string;
  readonly userId: string;
  readonly deviceId: string;
  readonly tenantId: string | null;
  readonly propertyId: string | null;
  readonly scope: 'tenant' | 'platform';
  readonly status: SessionStatus;
  readonly revokedReason: RevokeReason | null;
  readonly createdAt: Date;
  readonly lastUsedAt: Date;
  readonly expiresAt: Date;
  readonly absoluteExpiresAt: Date;
}

export interface RefreshTokenRecord {
  readonly hash: string;
  readonly sessionId: string;
  readonly issuedAt: Date;
  readonly rotatedAt: Date | null;
}

export function newSession(id: string, userId: string, deviceId: string, now: Date): Session {
  return {
    id,
    userId,
    deviceId,
    tenantId: null,
    propertyId: null,
    scope: 'tenant',
    status: 'active',
    revokedReason: null,
    createdAt: now,
    lastUsedAt: now,
    expiresAt: new Date(now.getTime() + SESSION_POLICY.refreshSlidingMs),
    absoluteExpiresAt: new Date(now.getTime() + SESSION_POLICY.absoluteMs),
  };
}

export const isSessionUsable = (s: Session, now: Date): boolean =>
  s.status === 'active' && s.expiresAt.getTime() > now.getTime() && s.absoluteExpiresAt.getTime() > now.getTime();

export const SessionErrors = { SESSION_REVOKED: 'SESSION_REVOKED' } as const;

export type RefreshDecision =
  | { readonly kind: 'rotate'; readonly session: Session }
  | { readonly kind: 'reuse'; readonly session: Session }
  | { readonly kind: 'reject' };

/**
 * IAM-07 rotation rule. A refresh token that was already rotated (or belongs to a revoked session)
 * is a reuse: the whole session (token family) must be revoked. An active, unexpired session with
 * the current token rotates and slides its expiry (capped by the absolute expiry).
 */
export function decideRefresh(token: RefreshTokenRecord, session: Session | null, now: Date): RefreshDecision {
  if (!session) return { kind: 'reject' };
  if (token.rotatedAt !== null) return { kind: 'reuse', session };
  if (!isSessionUsable(session, now)) return { kind: 'reject' };
  const slid = Math.min(now.getTime() + SESSION_POLICY.refreshSlidingMs, session.absoluteExpiresAt.getTime());
  return { kind: 'rotate', session: { ...session, lastUsedAt: now, expiresAt: new Date(slid) } };
}

export const revokeSession = (s: Session, reason: RevokeReason): Session =>
  s.status === 'revoked' ? s : { ...s, status: 'revoked', revokedReason: reason };

export function sessionRevoked(): Result<never, DomainError> {
  return err(domainError(SessionErrors.SESSION_REVOKED, 'Your session has ended; sign in again'));
}

export const withContext = (
  s: Session,
  tenantId: string | null,
  propertyId: string | null,
  scope: 'tenant' | 'platform',
): Session => ({
  ...s,
  tenantId,
  propertyId,
  scope,
});
