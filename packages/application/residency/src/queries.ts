import { isActiveOn } from '@propsquare/domain-residency';
import type { Clock } from '@propsquare/shared-kernel';
import type { PropertyDirectory, ResidencyUnitOfWork } from './ports';
import type {
  BookingEligibilityFact,
  MemberFact,
  PrimaryOccupantFact,
  ResidencyQueries,
  UnitOccupantFact,
} from './public';
import { memberIdsByLocalDay, residencyToday } from './dates';
import { hasContact } from './effects';

/**
 * Implementation of the published queries: each call runs in its own transaction (ADR-0005). "Today" is the property's
 * local date (BR-MNY-06, D2): the zone is read through `properties` before the transaction opens.
 */
export function createResidencyQueries(
  uow: ResidencyUnitOfWork,
  clock: Clock,
  properties: Pick<PropertyDirectory, 'timezones'>,
): ResidencyQueries {
  const zoneOf = async (tenantId: string, propertyId: string): Promise<string | null> =>
    (await properties.timezones(tenantId, [propertyId])).get(propertyId) ?? null;
  return {
    async getPrimaryOccupants(tenantId, propertyId, unitIds, asOf) {
      if (unitIds.length === 0) return [];
      const zone = await zoneOf(tenantId, propertyId);
      if (!zone) return [];
      const day = residencyToday(asOf, zone);
      return uow.run({ tenantId, propertyId }, async (tx) => {
        const occupancies = await tx.occupancies.forUnits(unitIds);
        return occupancies
          .filter((o) => o.isPrimary && isActiveOn(o, day))
          .map((o): PrimaryOccupantFact => ({ unitId: o.unitId, memberId: o.memberId }));
      });
    },

    async getOccupanciesOverlapping(tenantId, propertyId, from, to) {
      return uow.run({ tenantId, propertyId }, async (tx) =>
        (await tx.occupancies.overlapping(from, to)).map((o) => ({
          unitId: o.unitId,
          memberId: o.memberId,
          isPrimary: o.isPrimary,
          startDate: o.startDate,
          endDate: o.endDate,
        })),
      );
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

    async getBillableMembers(tenantId, propertyId) {
      return uow.run({ tenantId, propertyId }, async (tx) =>
        (await tx.members.billable()).map((m): MemberFact => ({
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
      if (propertyIds.length === 0) return [];
      const zones = await properties.timezones(tenantId, propertyIds);
      return uow.run({ tenantId, propertyId: null, userId, tenantWide: true }, async (tx) => {
        const members = (await tx.members.byUserInTenant(userId)).filter(
          (m) => m.status !== 'archived' && propertyIds.includes(m.propertyId),
        );
        if (members.length === 0) return [];
        const rows = [];
        for (const [day, ids] of memberIdsByLocalDay(members, zones, asOf))
          rows.push(...(await tx.occupancies.activeForMembers(ids, day)));
        return [...new Set(rows.map((r) => r.occupancy.unitId))];
      });
    },

    async unitIdsByOccupantName(tenantId, propertyId, query) {
      const q = query.trim();
      if (q === '') return [];
      const zone = await zoneOf(tenantId, propertyId);
      if (!zone) return [];
      return uow.run({ tenantId, propertyId }, (tx) =>
        tx.occupancies.unitIdsByOccupantName(q, residencyToday(clock.now(), zone)),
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

    async bookingEligibility({ tenantId, propertyId, memberId, unitId, onDate }) {
      return uow.run({ tenantId, propertyId }, async (tx): Promise<BookingEligibilityFact | null> => {
        const m = await tx.members.get(memberId);
        if (!m || m.propertyId !== propertyId) return null;
        let occupancy: BookingEligibilityFact['occupancy'] = null;
        if (unitId !== null) {
          const active = (await tx.occupancies.forUnits([unitId])).find(
            (o) => o.memberId === memberId && isActiveOn(o, onDate),
          );
          if (active) occupancy = { type: active.type, isPrimary: active.isPrimary };
        }
        return { memberId, memberStatus: m.status, occupancy };
      });
    },

    async consumerFactsForUser({ tenantId, propertyId, userId, asOf }) {
      const zone = await zoneOf(tenantId, propertyId);
      if (!zone) return { memberId: null, activeUnitIds: [] };
      const day = residencyToday(asOf, zone);
      return uow.run({ tenantId, propertyId: null, userId, tenantWide: true }, async (tx) => {
        // I4 slice 7 fix (OQ-94): only an active member is a consumer of the documents. An invited or suspended member
        // has no member account and no unit facts here, so every /me document read is a 404 as for a former occupant.
        const live = (await tx.members.byUserInTenant(userId)).filter(
          (m) => m.propertyId === propertyId && m.status === 'active',
        );
        const memberId = live[0]?.id ?? null;
        if (live.length === 0) return { memberId, activeUnitIds: [] };
        const rows = await tx.occupancies.activeForMembers(
          live.map((m) => m.id),
          day,
        );
        return { memberId, activeUnitIds: [...new Set(rows.map((r) => r.occupancy.unitId))] };
      });
    },

    async memberIdForUser({ tenantId, propertyId, userId }) {
      return uow.run({ tenantId, propertyId: null, userId, tenantWide: true }, async (tx) => {
        // m12: an active member first, then the oldest by created_at, id. The port returns members in that order, and
        // the stable sort keeps it within each group, so the choice does not depend on row order.
        const live = (await tx.members.byUserInTenant(userId))
          .filter((m) => m.propertyId === propertyId && m.status !== 'archived')
          .sort((x, y) => Number(y.status === 'active') - Number(x.status === 'active'));
        return live[0]?.id ?? null;
      });
    },

    async memberIdsForUsers({ tenantId, propertyId, userIds }) {
      const unique = [...new Set(userIds)];
      if (unique.length === 0) return new Map<string, string>();
      return uow.run({ tenantId, propertyId: null, tenantWide: true }, async (tx) => {
        // R27 (OQ-374): one read; per user the memberIdForUser choice (m12): not archived, active first, then the oldest.
        const rows = (await tx.members.byUsersInProperty(unique, propertyId)).filter(
          (m) => m.propertyId === propertyId && m.status !== 'archived' && m.userId !== null,
        );
        const out = new Map<string, string>();
        for (const userId of unique) {
          const mine = rows
            .filter((m) => m.userId === userId)
            .sort((x, y) => Number(y.status === 'active') - Number(x.status === 'active'));
          if (mine[0]) out.set(userId, mine[0].id);
        }
        return out;
      });
    },

    async membersForPreferenceBackfill({ tenantId, after, limit }) {
      const size = Math.min(500, Math.max(1, Math.trunc(limit)));
      return uow.run({ tenantId, propertyId: null, tenantWide: true }, async (tx) => {
        const page = await tx.members.pageForTenant(after, size);
        const items = page.map((m) => ({
          memberId: m.id,
          propertyId: m.propertyId,
          notificationPrefs: {
            email: m.notificationPrefs.email,
            sms: m.notificationPrefs.sms,
            push: m.notificationPrefs.push,
          },
          version: m.version,
        }));
        return { items, next: items.length === size ? (items.at(-1)?.memberId ?? null) : null };
      });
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
