import type { Member, Occupancy } from '@propsquare/domain-residency';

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
