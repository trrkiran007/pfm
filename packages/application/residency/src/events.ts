/** Events published by the residency context (ADR-0006). Payloads change additively only. */
export const ResidencyEvents = {
  MemberCreated: 'residency.member.created.v1',
  OccupancyChanged: 'residency.occupancy.changed.v1',
  PrimaryContactChanged: 'residency.primary-contact.changed.v1',
  JoinRequestApproved: 'residency.join-request.approved.v1',
} as const;
