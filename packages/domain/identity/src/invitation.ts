import {
  defineStateMachine,
  domainError,
  err,
  ok,
  type DomainError,
  type Result,
  type TenantRole,
} from '@propsquare/shared-kernel';
import type { Identifier } from './identifier';

export type InvitationStatus = 'pending' | 'accepted' | 'revoked' | 'expired';

export const InvitationStateMachine = defineStateMachine<InvitationStatus>('invitation', {
  pending: ['accepted', 'revoked', 'expired'],
  accepted: [],
  revoked: [],
  expired: [],
});

/** IAM-03 / IAM-04: invitation by email or mobile with a role and a property list. */
export interface Invitation {
  readonly id: string;
  readonly tenantId: string;
  readonly target: Identifier;
  readonly role: TenantRole;
  readonly propertyIds: readonly string[];
  readonly status: InvitationStatus;
  readonly expiresAt: Date;
  readonly invitedBy: string | null;
  readonly acceptedBy: string | null;
  readonly version: number;
}

export const INVITATION_INVALID = 'INVITATION_INVALID';

export function newInvitation(
  id: string,
  tenantId: string,
  target: Identifier,
  role: TenantRole,
  propertyIds: readonly string[],
  invitedBy: string | null,
  now: Date,
  expiryDays: number,
): Invitation {
  return {
    id,
    tenantId,
    target,
    role,
    propertyIds: [...propertyIds],
    status: 'pending',
    expiresAt: new Date(now.getTime() + expiryDays * 24 * 3600_000),
    invitedBy,
    acceptedBy: null,
    version: 1,
  };
}

/** Effective status: a pending invitation past its expiry is expired (IAM-03, default 7 days). */
export const effectiveStatus = (inv: Invitation, now: Date): InvitationStatus =>
  inv.status === 'pending' && inv.expiresAt.getTime() <= now.getTime() ? 'expired' : inv.status;

export function acceptInvitation(inv: Invitation, userId: string, now: Date): Result<Invitation, DomainError> {
  if (effectiveStatus(inv, now) !== 'pending')
    return err(domainError(INVITATION_INVALID, 'This invitation is no longer valid'));
  return ok({ ...inv, status: 'accepted', acceptedBy: userId, version: inv.version + 1 });
}

export function revokeInvitation(inv: Invitation, now: Date): Result<Invitation, DomainError> {
  const t = InvitationStateMachine.transition(effectiveStatus(inv, now), 'revoked');
  return t.ok ? ok({ ...inv, status: 'revoked', version: inv.version + 1 }) : t;
}

/** Does the verified identifier match the invitation's target? (the invitee proves possession by OTP) */
export const invitationMatches = (inv: Invitation, id: Identifier): boolean =>
  inv.target.kind === id.kind && inv.target.value === id.value;
