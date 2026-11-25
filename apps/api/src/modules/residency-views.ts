import type { Member, Occupancy } from '@propsquare/application-residency';

/** API views of residency: camelCase, no domain objects leave the module (CLAUDE.md section 4). */

export const memberView = (m: Member) => ({
  id: m.id,
  propertyId: m.propertyId,
  name: m.name,
  mobile: m.mobile,
  email: m.email,
  preferredLanguage: m.preferredLanguage,
  notificationPrefs: { ...m.notificationPrefs },
  memberNo: m.memberNo,
  status: m.status,
  version: m.version,
});

export const occupancyView = (o: Occupancy) => ({
  id: o.id,
  unitId: o.unitId,
  memberId: o.memberId,
  type: o.type,
  startDate: o.startDate,
  endDate: o.endDate,
  isPrimary: o.isPrimary,
  version: o.version,
});

/** PRP-07 occupant row as shown on the unit detail. */
export const unitOccupantView = (o: {
  readonly occupancyId: string;
  readonly memberId: string;
  readonly memberName: string;
  readonly type: string;
  readonly isPrimary: boolean;
  readonly startDate: string;
  readonly endDate: string | null;
}) => ({
  occupancyId: o.occupancyId,
  memberId: o.memberId,
  memberName: o.memberName,
  type: o.type,
  isPrimary: o.isPrimary,
  startDate: o.startDate,
  endDate: o.endDate,
});

/** IAM-04 join code as staff see it (not a secret: a lookup value that staff rotate or disable). */
export const joinCodeView = (c: { id: string; code: string; status: string; version: number }) => ({
  id: c.id,
  code: c.code,
  status: c.status,
  version: c.version,
});

/** IAM-04 join request; the requester's user id is not exposed. */
export const joinRequestView = (r: {
  id: string;
  propertyId: string;
  unitCode: string | null;
  name: string;
  mobile: string | null;
  email: string | null;
  status: string;
  rejectionReason: string | null;
  version: number;
}) => ({
  id: r.id,
  propertyId: r.propertyId,
  unitCode: r.unitCode,
  name: r.name,
  mobile: r.mobile,
  email: r.email,
  status: r.status,
  rejectionReason: r.rejectionReason,
  version: r.version,
});

/** MEM-07 family invitation. */
export const familyInvitationView = (f: {
  id: string;
  propertyId: string;
  unitId: string;
  inviteeName: string;
  inviteeMobile: string | null;
  inviteeEmail: string | null;
  status: string;
  version: number;
}) => ({
  id: f.id,
  propertyId: f.propertyId,
  unitId: f.unitId,
  inviteeName: f.inviteeName,
  inviteeMobile: f.inviteeMobile,
  inviteeEmail: f.inviteeEmail,
  status: f.status,
  version: f.version,
});
