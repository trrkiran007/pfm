import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { Issues } from './issues';

/** IAM-04 / OQ-23: a property's join code is a rotatable, disable-able lookup value (not a secret). */
export const JOIN_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const JOIN_CODE_STATUSES = ['active', 'disabled'] as const;
export type JoinCodeStatus = (typeof JOIN_CODE_STATUSES)[number];

export interface JoinCodeScope {
  readonly tenantId: string;
  readonly propertyId: string;
}

export interface JoinCode extends JoinCodeScope {
  readonly id: string;
  readonly code: string;
  readonly status: JoinCodeStatus;
  readonly version: number;
}

const JOIN_CODE_RE = new RegExp(`^[${JOIN_CODE_ALPHABET}]{10,32}$`);

export function isValidJoinCode(raw: string): boolean {
  return JOIN_CODE_RE.test(raw.trim().toUpperCase());
}

/**
 * Generates a join code from caller-supplied random bytes (domain code never draws randomness itself).
 * Bytes at or above the largest multiple of the alphabet size are rejected, so every symbol is equally
 * likely. Fails when there are too few usable bytes.
 */
export function generateJoinCode(bytes: Uint8Array, length = 12): Result<string, DomainError> {
  const n = JOIN_CODE_ALPHABET.length;
  if (length < 10 || length > 32)
    return err(domainError('VALIDATION_FAILED', 'Join code length must be 10 to 32', [{ field: 'length' }]));
  const limit = 256 - (256 % n);
  let out = '';
  for (const b of bytes) {
    if (b >= limit) continue;
    out += JOIN_CODE_ALPHABET[b % n];
    if (out.length === length) return ok(out);
  }
  return err(domainError('VALIDATION_FAILED', 'Not enough random material to generate a join code'));
}

export function createJoinCode(scope: JoinCodeScope, code: string, id: string): Result<JoinCode, DomainError> {
  const issues = new Issues();
  const normal = code.trim().toUpperCase();
  if (!isValidJoinCode(normal)) issues.add('code', 'must be 10 to 32 letters or digits (no I, L, O, 0 or 1)');
  return issues.result({
    id,
    tenantId: scope.tenantId,
    propertyId: scope.propertyId,
    code: normal,
    status: 'active',
    version: 1,
  });
}

/** Rotation replaces the code value and re-enables the join; the previous code stops working. */
export function rotateJoinCode(c: JoinCode, nextCode: string): Result<JoinCode, DomainError> {
  const issues = new Issues();
  const normal = nextCode.trim().toUpperCase();
  if (!isValidJoinCode(normal)) issues.add('code', 'must be 10 to 32 letters or digits (no I, L, O, 0 or 1)');
  return issues.result({ ...c, code: normal, status: 'active', version: c.version + 1 });
}

export function disableJoinCode(c: JoinCode): Result<JoinCode, DomainError> {
  return ok({ ...c, status: 'disabled', version: c.version + 1 });
}

export interface JoinRequestScope extends JoinCodeScope {
  readonly id: string;
}

export const JOIN_REQUEST_STATUS = ['pending', 'approved', 'rejected'] as const;
export type JoinRequestStatus = (typeof JOIN_REQUEST_STATUS)[number];

export interface JoinRequest extends JoinCodeScope {
  readonly id: string;
  readonly userId: string;
  readonly joinCodeId: string;
  /** Unit the requester claims; null when the request names no unit (staff link one on approval). */
  readonly unitCode: string | null;
  readonly name: string;
  readonly mobile: string | null;
  readonly email: string | null;
  readonly status: JoinRequestStatus;
  readonly rejectionReason: string | null;
  readonly version: number;
}

export interface JoinRequestInput {
  readonly userId: string;
  readonly joinCodeId: string;
  readonly unitCode?: string | null;
  readonly name: string;
  readonly mobile: string | null;
  readonly email: string | null;
}

export function createJoinRequest(scope: JoinRequestScope, input: JoinRequestInput): Result<JoinRequest, DomainError> {
  const issues = new Issues();
  // A claimed unit is optional; one that is given must not be blank (IAM-04).
  const unitCode = input.unitCode == null ? null : input.unitCode.trim();
  const name = input.name.trim();
  if (unitCode !== null && (unitCode === '' || unitCode.length > 40))
    issues.add('unitCode', 'must be 1 to 40 characters when given');
  if (name === '' || name.length > 120) issues.add('name', 'is required and at most 120 characters');
  if ((input.mobile ?? '') === '' && (input.email ?? '') === '')
    issues.add('mobile', 'a mobile number or an email is required');
  return issues.result({
    id: scope.id,
    tenantId: scope.tenantId,
    propertyId: scope.propertyId,
    userId: input.userId,
    joinCodeId: input.joinCodeId,
    unitCode,
    name,
    mobile: input.mobile,
    email: input.email,
    status: 'pending' as JoinRequestStatus,
    rejectionReason: null,
    version: 1,
  });
}

const pendingOnly = (r: JoinRequest): Result<JoinRequest, DomainError> | null =>
  r.status === 'pending' ? null : err(domainError('INVALID_STATE', `Join request is ${r.status}`));

export function approveJoinRequest(r: JoinRequest): Result<JoinRequest, DomainError> {
  return pendingOnly(r) ?? ok({ ...r, status: 'approved', version: r.version + 1 });
}

export function rejectJoinRequest(r: JoinRequest, reason: string): Result<JoinRequest, DomainError> {
  const guard = pendingOnly(r);
  if (guard) return guard;
  const trimmed = reason.trim();
  if (trimmed === '' || trimmed.length > 500)
    return err(domainError('VALIDATION_FAILED', 'Reason is required', [{ field: 'reason' }]));
  return ok({ ...r, status: 'rejected', rejectionReason: trimmed, version: r.version + 1 });
}
