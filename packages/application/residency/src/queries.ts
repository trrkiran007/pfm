import { isActiveOn } from '@propsquare/domain-residency';
import type { Clock } from '@propsquare/shared-kernel';
import type { ResidencyUnitOfWork } from './ports';
import type { MemberFact, PrimaryOccupantFact, ResidencyQueries, UnitOccupantFact } from './public';
import { residencyToday } from './dates';
import { hasContact } from './effects';

/** Implementation of the published queries: each call runs in its own transaction (ADR-0005). */
export function createResidencyQueries(uow: ResidencyUnitOfWork, clock: Clock): ResidencyQueries {
  return {
    async getPrimaryOccupants(tenantId, propertyId, unitIds, asOf) {
      if (unitIds.length === 0) return [];
      const day = residencyToday(asOf);
      return uow.run({ tenantId, propertyId }, async (tx) => {
        const occupancies = await tx.occupancies.forUnits(unitIds);
        return occupancies
          .filter((o) => o.isPrimary && isActiveOn(o, day))
          .map((o): PrimaryOccupantFact => ({ unitId: o.unitId, memberId: o.memberId }));
      });
    },

    async getMembers(tenantId, propertyId, memberIds) {
      if (memberIds.length === 0) return [];
      return uow.run({ tenantId, propertyId }, async (tx) =>
        (await tx.members.getMany(memberIds)).map((m): MemberFact => ({
          id: m.id,
          name: m.name,
          mobile: m.mobile,
          email: m.email,
          memberNo: m.memberNo,
          status: m.status,
        })),
      );
    },

    async activeUnitIdsForUser(tenantId, userId, asOf, propertyIds) {
      const day = residencyToday(asOf);
      if (propertyIds.length === 0) return [];
      return uow.run({ tenantId, propertyId: null, userId, tenantWide: true }, async (tx) => {
        const members = (await tx.members.byUserInTenant(userId)).filter(
          (m) => m.status !== 'archived' && propertyIds.includes(m.propertyId),
        );
        if (members.length === 0) return [];
        const rows = await tx.occupancies.activeForMembers(
          members.map((m) => m.id),
          day,
        );
        return [...new Set(rows.map((r) => r.occupancy.unitId))];
      });
    },

    async unitIdsByOccupantName(tenantId, propertyId, query) {
      const q = query.trim();
      if (q === '') return [];
      return uow.run({ tenantId, propertyId }, (tx) =>
        tx.occupancies.unitIdsByOccupantName(q, residencyToday(clock.now())),
      );
    },

    async occupantsOfUnit(tenantId, propertyId, unitId) {
      return uow.run({ tenantId, propertyId }, async (tx) =>
        (await tx.occupancies.listWithNamesForUnit(unitId)).map((r): UnitOccupantFact => ({
          occupancyId: r.occupancy.id,
          memberId: r.occupancy.memberId,
          memberName: r.memberName,
          type: r.occupancy.type,
          isPrimary: r.occupancy.isPrimary,
          startDate: r.occupancy.startDate,
          endDate: r.occupancy.endDate,
        })),
      );
    },

    async countMembers(tenantId) {
      return uow.run({ tenantId, propertyId: null, tenantWide: true }, (tx) => tx.members.countForTenant());
    },

    async invitationTargetOfMember({ tenantId, propertyId, memberId }) {
      return uow.run({ tenantId, propertyId }, async (tx) => {
        const m = await tx.members.get(memberId);
        if (!m || m.propertyId !== propertyId || m.status === 'archived' || !hasContact(m)) return null;
        return { mobile: m.mobile, email: m.email };
      });
    },
  };
}
