import { isActiveOn, type OccupancyType } from '@propsquare/domain-residency';
import type { PropertyDirectory, ResidencyUnitOfWork } from './ports';
import type { ResidencyAudienceFilter, ResidencyAudienceQueries } from './public';
import { residencyToday } from './dates';

/** The largest page one call answers. */
export const AUDIENCE_MAX_PAGE = 5000;

/**
 * I7 slice 7 (COM-04; I7.md "Contexts and published interfaces"): Residency's published audience reads for announcements. Member
 * ids only, ascending, keyset-paged by `after`; archived members never. "Active" is an occupancy active on the property's day of
 * `asOf` (BR-MNY-06: the zone is read before the transaction; an unknown property answers nothing). One transaction per call,
 * read-only and possibly stale (CLAUDE.md section 5). Each page reads the audience in one query per repository and pages it in
 * memory: an audience is at most the property's members.
 */
export function createResidencyAudienceQueries(
  uow: ResidencyUnitOfWork,
  properties: Pick<PropertyDirectory, 'timezones'>,
): ResidencyAudienceQueries {
  return {
    async audienceMemberIds(input) {
      if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > AUDIENCE_MAX_PAGE)
        throw new RangeError(`audienceMemberIds: limit must be 1..${AUDIENCE_MAX_PAGE}`);
      const filter: ResidencyAudienceFilter = input.filter;
      if (filter.kind === 'units' && filter.unitIds.length === 0) return { items: [], next: null };
      const zone = (await properties.timezones(input.tenantId, [input.propertyId])).get(input.propertyId);
      if (!zone) return { items: [], next: null };
      const day = residencyToday(input.asOf, zone);
      const all = await uow.run({ tenantId: input.tenantId, propertyId: input.propertyId }, async (tx) => {
        if (filter.kind === 'property')
          return (await tx.members.billable()).filter((m) => m.propertyId === input.propertyId).map((m) => m.id);
        const occupancies =
          filter.kind === 'units'
            ? await tx.occupancies.forUnits(filter.unitIds)
            : (await tx.occupancies.overlapping(day, day)).filter((o) =>
                (filter.occupancyTypes as readonly OccupancyType[]).includes(o.type),
              );
        const candidates = [
          ...new Set(
            occupancies.filter((o) => o.propertyId === input.propertyId && isActiveOn(o, day)).map((o) => o.memberId),
          ),
        ];
        if (candidates.length === 0) return [];
        return (await tx.members.getMany(candidates))
          .filter((m) => m.propertyId === input.propertyId && m.status !== 'archived')
          .map((m) => m.id);
      });
      const sorted = [...new Set(all)].sort().filter((id) => input.after === null || id > input.after);
      const items = sorted.slice(0, input.limit);
      return { items, next: sorted.length > input.limit ? (items.at(-1) ?? null) : null };
    },

    async activeMemberIds(input) {
      const ids = [...new Set(input.memberIds)];
      if (ids.length === 0) return [];
      const rows = await uow.run({ tenantId: input.tenantId, propertyId: input.propertyId }, (tx) =>
        tx.members.getMany(ids),
      );
      return rows
        .filter((m) => m.propertyId === input.propertyId && m.status !== 'archived')
        .map((m) => m.id)
        .sort();
    },
  };
}
