import { domainError, err, ErrorCodes, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import type { Identifier } from './identifier';

export type UserStatus = 'active' | 'disabled';

/**
 * One identity across tenants and properties (IAM-01). Tenant membership is expressed only by role
 * assignments; deactivating staff in a tenant (IAM-09) revokes those, not the user.
 */
export interface User {
  readonly id: string;
  readonly email: string | null;
  readonly mobile: string | null;
  readonly emailVerifiedAt: Date | null;
  readonly mobileVerifiedAt: Date | null;
  readonly passwordHash: string | null;
  readonly displayName: string | null;
  readonly status: UserStatus;
  readonly failedLoginCount: number;
  readonly failedLoginWindowStart: Date | null;
  readonly lockedUntil: Date | null;
  readonly mfaEnabled: boolean;
  readonly mfaSecretEnc: Uint8Array | null;
  readonly version: number;
}

/** NFR-07 lockout: 10 failed password attempts within 15 minutes lock password sign-in for 15 minutes. */
export const LOCKOUT_POLICY = { maxFailures: 10, windowMs: 15 * 60_000, lockMs: 15 * 60_000 } as const;

export const PASSWORD_POLICY = { minLength: 10, maxLength: 128 } as const;

export function newUser(id: string, identifier: Identifier, displayName: string | null, verifiedAt: Date | null): User {
  return {
    id,
    email: identifier.kind === 'email' ? identifier.value : null,
    mobile: identifier.kind === 'mobile' ? identifier.value : null,
    emailVerifiedAt: identifier.kind === 'email' ? verifiedAt : null,
    mobileVerifiedAt: identifier.kind === 'mobile' ? verifiedAt : null,
    passwordHash: null,
    displayName: displayName?.trim() || null,
    status: 'active',
    failedLoginCount: 0,
    failedLoginWindowStart: null,
    lockedUntil: null,
    mfaEnabled: false,
    mfaSecretEnc: null,
    version: 1,
  };
}

/** IAM-01: identifiers are verified before first use; an OTP to the identifier proves possession. */
export function markVerified(u: User, id: Identifier, at: Date): User {
  if (id.kind === 'email' && u.email === id.value)
    return { ...u, emailVerifiedAt: u.emailVerifiedAt ?? at, version: u.version + 1 };
  if (id.kind === 'mobile' && u.mobile === id.value)
    return { ...u, mobileVerifiedAt: u.mobileVerifiedAt ?? at, version: u.version + 1 };
  return u;
}

const E164_MOBILE = /^\+[1-9]\d{7,14}$/;

/**
 * OQ-398 (R36): on accepting an email invitation, the member's recorded mobile becomes a login identifier of the user. A mobile OTP
 * proves possession at each sign-in, so it is attached unverified. Null when nothing is attached: no or malformed mobile, the user
 * already has a mobile (never replaced), or another user holds it.
 */
export function attachInvitedMobile(u: User, mobile: string | null, heldByOther: boolean): User | null {
  const m = mobile?.trim();
  if (!m || !E164_MOBILE.test(m) || u.mobile !== null || heldByOther) return null;
  return { ...u, mobile: m, mobileVerifiedAt: null, version: u.version + 1 };
}

export const isLocked = (u: User, now: Date): boolean =>
  u.lockedUntil !== null && u.lockedUntil.getTime() > now.getTime();

/** Record a failed password attempt; locks after the policy threshold. */
export function recordFailedLogin(u: User, now: Date): User {
  const windowOpen =
    u.failedLoginWindowStart && now.getTime() - u.failedLoginWindowStart.getTime() < LOCKOUT_POLICY.windowMs;
  const count = windowOpen ? u.failedLoginCount + 1 : 1;
  const start = windowOpen ? u.failedLoginWindowStart : now;
  const lock = count >= LOCKOUT_POLICY.maxFailures ? new Date(now.getTime() + LOCKOUT_POLICY.lockMs) : u.lockedUntil;
  return {
    ...u,
    failedLoginCount: count >= LOCKOUT_POLICY.maxFailures ? 0 : count,
    failedLoginWindowStart: count >= LOCKOUT_POLICY.maxFailures ? null : start,
    lockedUntil: lock,
    version: u.version + 1,
  };
}

export const recordSuccessfulLogin = (u: User): User =>
  u.failedLoginCount === 0 && u.lockedUntil === null
    ? u
    : { ...u, failedLoginCount: 0, failedLoginWindowStart: null, lockedUntil: null, version: u.version + 1 };

/** Password rules (NFR-07): 10–128 characters, not trivially guessable. */
export function validatePassword(
  password: unknown,
  identifiers: readonly (string | null)[],
): Result<string, DomainError> {
  const issue = (message: string) =>
    err(domainError(ErrorCodes.VALIDATION_FAILED, 'Validation failed', [{ field: 'password', message }]));
  if (typeof password !== 'string') return issue('is required');
  if (password.length < PASSWORD_POLICY.minLength)
    return issue(`must be at least ${PASSWORD_POLICY.minLength} characters`);
  if (password.length > PASSWORD_POLICY.maxLength)
    return issue(`must be at most ${PASSWORD_POLICY.maxLength} characters`);
  if (/^(.)\1*$/.test(password)) return issue('must not repeat a single character');
  const lower = password.toLowerCase();
  if (identifiers.some((i) => i && lower.includes(i.toLowerCase().replace(/^\+/, ''))))
    return issue('must not contain your email or mobile number');
  return ok(password);
}

/** Personal fields of a user, for audit PII separation (ADR-0014). */
export const USER_PII_FIELDS = ['email', 'mobile', 'displayName'] as const;
