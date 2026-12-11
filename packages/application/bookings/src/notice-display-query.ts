import type { BookingsUnitOfWork } from './ports';

/**
 * I7 slice 3 (COM-01, COM-05 merge fields; ADR-0018): what a notice shows about a booking (the amenity's name, the slot and the
 * unit), read when the notice is rendered. Another property's booking and unknown ids are absent. Read-only and possibly stale.
 */
export interface BookingNoticeFact {
  readonly id: string;
  readonly amenityName: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly unitId: string | null;
}

export interface BookingNoticeDisplayQueries {
  bookings(tenantId: string, propertyId: string, ids: readonly string[]): Promise<BookingNoticeFact[]>;
}

export function createBookingNoticeDisplayQueries(uow: BookingsUnitOfWork): BookingNoticeDisplayQueries {
  return {
    async bookings(tenantId, propertyId, ids) {
      const unique = [...new Set(ids)];
      if (unique.length === 0) return [];
      return uow.run({ tenantId, propertyId, userId: null }, async (tx) => {
        const out: BookingNoticeFact[] = [];
        const names = new Map<string, string | null>();
        for (const id of unique) {
          const b = await tx.bookings.get(id);
          if (!b || b.propertyId !== propertyId) continue;
          if (!names.has(b.amenityId)) names.set(b.amenityId, (await tx.amenities.get(b.amenityId))?.name ?? null);
          const amenityName = names.get(b.amenityId);
          if (!amenityName) continue;
          out.push({
            id: b.id,
            amenityName,
            startsAt: b.startsAt.toISOString(),
            endsAt: b.endsAt.toISOString(),
            unitId: b.unitId,
          });
        }
        return out;
      });
    },
  };
}
