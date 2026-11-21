import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';

/** BR-ACC-03: OTPs expire in 5 minutes, allow 5 attempts, 5 requests per hour per identifier. */
export const OTP_POLICY = { ttlMs: 5 * 60_000, maxAttempts: 5, maxRequestsPerHour: 5, digits: 6 } as const;

export const OtpPurposes = ['login', 'invitation', 'password_reset', 'verify_identifier'] as const;
export type OtpPurpose = (typeof OtpPurposes)[number];
export const isOtpPurpose = (v: unknown): v is OtpPurpose =>
  typeof v === 'string' && (OtpPurposes as readonly string[]).includes(v);

export interface OtpChallenge {
  readonly id: string;
  /** HMAC of the identifier: challenges never hold a mobile or email in clear (ADR-0013). */
  readonly identifierHash: string;
  readonly purpose: OtpPurpose;
  readonly codeHash: string;
  readonly expiresAt: Date;
  readonly attempts: number;
  readonly consumedAt: Date | null;
  readonly createdAt: Date;
}

export const OtpErrors = {
  RATE_LIMITED: 'RATE_LIMITED',
  OTP_INVALID: 'OTP_INVALID',
  OTP_EXPIRED: 'OTP_EXPIRED',
  OTP_ATTEMPTS_EXCEEDED: 'OTP_ATTEMPTS_EXCEEDED',
} as const;

/** BR-ACC-03 request limit: `recentRequests` = challenges for this identifier in the last hour. */
export function canIssueOtp(recentRequests: number): Result<true, DomainError> {
  return recentRequests >= OTP_POLICY.maxRequestsPerHour
    ? err(
        domainError(OtpErrors.RATE_LIMITED, 'Too many codes requested; try again later', [{ retryAfterSeconds: 3600 }]),
      )
    : ok(true);
}

export function newChallenge(
  id: string,
  identifierHash: string,
  purpose: OtpPurpose,
  codeHash: string,
  now: Date,
): OtpChallenge {
  return {
    id,
    identifierHash,
    purpose,
    codeHash,
    expiresAt: new Date(now.getTime() + OTP_POLICY.ttlMs),
    attempts: 0,
    consumedAt: null,
    createdAt: now,
  };
}

export interface OtpAttemptOutcome {
  /** The challenge to persist (attempts incremented or consumed). */
  readonly challenge: OtpChallenge;
  readonly result: Result<true, DomainError>;
}

/**
 * BR-ACC-03 verification. Every attempt counts — including the successful one — and a consumed
 * challenge cannot be reused. `codeMatches` is computed by the caller with a constant-time compare.
 */
export function attemptOtp(ch: OtpChallenge, purpose: OtpPurpose, codeMatches: boolean, now: Date): OtpAttemptOutcome {
  const fail = (code: string, message: string, challenge: OtpChallenge = ch): OtpAttemptOutcome => ({
    challenge,
    result: err(domainError(code, message)),
  });
  if (ch.consumedAt !== null || ch.purpose !== purpose) return fail(OtpErrors.OTP_INVALID, 'This code is not valid');
  if (now.getTime() >= ch.expiresAt.getTime())
    return fail(OtpErrors.OTP_EXPIRED, 'This code has expired; request a new one');
  if (ch.attempts >= OTP_POLICY.maxAttempts)
    return fail(OtpErrors.OTP_ATTEMPTS_EXCEEDED, 'Too many attempts; request a new code');
  const attempts = ch.attempts + 1;
  if (!codeMatches) {
    const exhausted = attempts >= OTP_POLICY.maxAttempts;
    return fail(
      exhausted ? OtpErrors.OTP_ATTEMPTS_EXCEEDED : OtpErrors.OTP_INVALID,
      exhausted ? 'Too many attempts; request a new code' : 'This code is not valid',
      { ...ch, attempts },
    );
  }
  return { challenge: { ...ch, attempts, consumedAt: now }, result: ok(true) };
}
