/** Events published by the residency context (ADR-0006). Payloads change additively only. */
export const ResidencyEvents = {
  MemberCreated: 'residency.member.created.v1',
  OccupancyChanged: 'residency.occupancy.changed.v1',
  PrimaryContactChanged: 'residency.primary-contact.changed.v1',
  JoinRequestApproved: 'residency.join-request.approved.v1',
  /** M6: a member with a contact asks identity for a CONSUMER invitation (IAM-04, MEM-05, MEM-07). */
  MemberInvitationRequested: 'residency.member.invitation-requested.v1',
  /**
   * I7 slice 2 (OQ-329 expand step): a member's I2 notification flags changed through `PATCH /me/profile` or the staff edit;
   * Communications, which owns the preferences, mirrors them for one release. Ids, the member version and booleans only.
   */
  MemberNotificationPrefsChanged: 'residency.member.notification-prefs-changed.v1',
} as const;
