import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { Issues } from './issues';

export const FAMILY_INVITATION_STATUS = ['pending', 'approved', 'rejected'] as const;
export type FamilyInvitationStatus = (typeof FAMILY_INVITATION_STATUS)[number];

/** MEM-07 approval default: property setting `family_invites_require_approval`; absent means true. */
export function resolveApprovalRequired(setting: boolean | null | undefined): boolean {
  return setting ?? true;
}

export interface FamilyInvitationScope {
  readonly id: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly unitId: string;
}

export interface FamilyInvitationInput {
  readonly invitedByMemberId: string;
  /** True when the inviter holds the active primary occupancy on the unit. */
  readonly inviterIsPrimary: boolean;
  readonly inviteeName: string;
  readonly inviteeMobile: string | null;
  readonly inviteeEmail: string | null;
  /** Value of the `mem.family_invites` flag for the tenant. */
  readonly flagEnabled: boolean;
  readonly approvalRequired: boolean;
}

export interface FamilyInvitation extends FamilyInvitationScope {
  readonly invitedByMemberId: string;
  readonly inviteeName: string;
  readonly inviteeMobile: string | null;
  readonly inviteeEmail: string | null;
  readonly status: FamilyInvitationStatus;
  readonly version: number;
}

export function createFamilyInvitation(
  scope: FamilyInvitationScope,
  input: FamilyInvitationInput,
): Result<FamilyInvitation, DomainError> {
  if (!input.flagEnabled)
    return err(domainError('FEATURE_DISABLED', 'Family invitations are not enabled for this tenant'));
  if (!input.inviterIsPrimary)
    return err(domainError('FORBIDDEN', 'Only the primary occupant can invite family members'));
  const issues = new Issues();
  const name = input.inviteeName.trim();
  if (name === '' || name.length > 120) issues.add('inviteeName', 'is required and at most 120 characters');
  if ((input.inviteeMobile ?? '') === '' && (input.inviteeEmail ?? '') === '')
    issues.add('inviteeMobile', 'a mobile number or an email is required');
  return issues.result({
    id: scope.id,
    tenantId: scope.tenantId,
    propertyId: scope.propertyId,
    unitId: scope.unitId,
    invitedByMemberId: input.invitedByMemberId,
    inviteeName: name,
    inviteeMobile: input.inviteeMobile,
    inviteeEmail: input.inviteeEmail,
    status: input.approvalRequired ? 'pending' : 'approved',
    version: 1,
  });
}

const decide = (f: FamilyInvitation, to: 'approved' | 'rejected'): Result<FamilyInvitation, DomainError> =>
  f.status !== 'pending'
    ? err(domainError('INVALID_STATE', `Family invitation is ${f.status}`))
    : ok({ ...f, status: to, version: f.version + 1 });

export const approveFamilyInvitation = (f: FamilyInvitation) => decide(f, 'approved');
export const rejectFamilyInvitation = (f: FamilyInvitation) => decide(f, 'rejected');
