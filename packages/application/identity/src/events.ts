/** Events published by the identity context (ADR-0006). Payloads never carry personal data. */
export const IdentityEvents = {
  InvitationCreated: 'identity.invitation.created.v1',
  InvitationAccepted: 'identity.invitation.accepted.v1',
  InvitationRevoked: 'identity.invitation.revoked.v1',
  UserDeactivated: 'identity.user.deactivated.v1',
} as const;
