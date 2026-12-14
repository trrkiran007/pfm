import type { MemberAudienceRead, PropertyDirectory, ResidencyUnitOfWork } from './ports';
import type { ResidencyAudienceFilter, ResidencyAudienceQueries } from './public';
import { residencyToday } from './dates';

/** The largest page one call answers. */
export const AUDIENCE_MAX_PAGE = 5000;

/**
 * I7 slice 7 (COM-04; I7.md "Contexts and published interfaces"): Residency's published audience reads for announcements. Member
 * ids only, ascending, keyset-paged by `after`; archived members never. "Active" is an occupancy active on the property's day of
 * `asOf` (BR-MNY-06: the zone is read before the transaction; an unknown property answers nothing). One transaction per call,
 * read-only and possibly stale (CLAUDE.md section 5).
 *
 * Fix pass (R50 m3, OQ-429): each page is one SQL keyset read of ids (`id > $after ORDER BY id LIMIT $limit + 1`), never the
 * property's member rows loaded and paged in memory.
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
      const read: MemberAudienceRead =
        filter.kind === 'property'
          ? { kind: 'property' }
          : filter.kind === 'units'
            ? { kind: 'units', unitIds: [...new Set(filter.unitIds)], day }
            : { kind: 'occupancy_types', occupancyTypes: [...new Set(filter.occupancyTypes)], day };
      const rows = await uow.run({ tenantId: input.tenantId, propertyId: input.propertyId }, (tx) =>
        tx.audience.memberIds(read, input.after, input.limit + 1),
      );
      const items = rows.slice(0, input.limit);
      return { items, next: rows.length > input.limit ? (items.at(-1) ?? null) : null };
    },

    async activeMemberIds(input) {
      const ids = [...new Set(input.memberIds)];
      if (ids.length === 0) return [];
      return uow.run({ tenantId: input.tenantId, propertyId: input.propertyId }, (tx) => tx.audience.activeIds(ids));
    },
  };
}
