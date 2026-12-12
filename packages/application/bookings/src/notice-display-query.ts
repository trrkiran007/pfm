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
        // R25 m1: one batched read of the bookings and one of their amenities, no row lock.
        const byId = new Map((await tx.bookings.getMany(unique)).map((b) => [b.id, b] as const));
        const own = unique.flatMap((id) => {
          const b = byId.get(id);
          return b && b.propertyId === propertyId ? [b] : [];
        });
        const amenityIds = [...new Set(own.map((b) => b.amenityId))];
        const names = new Map(
          (amenityIds.length ? await tx.amenities.getMany(amenityIds) : []).map((a) => [a.id, a.name] as const),
        );
        const out: BookingNoticeFact[] = [];
        for (const b of own) {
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
