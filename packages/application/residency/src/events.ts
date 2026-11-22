/** Events published by the residency context (ADR-0006). Payloads change additively only. */
export const ResidencyEvents = {
  MemberCreated: 'residency.member.created.v1',
  OccupancyChanged: 'residency.occupancy.changed.v1',
  PrimaryContactChanged: 'residency.primary-contact.changed.v1',
  JoinRequestApproved: 'residency.join-request.approved.v1',
  /** M6: a member with a contact asks identity for a CONSUMER invitation (IAM-04, MEM-05, MEM-07). */
  MemberInvitationRequested: 'residency.member.invitation-requested.v1',
} as const;
