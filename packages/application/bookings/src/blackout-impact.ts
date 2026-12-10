import type { Page, RequestMeta } from '@propsquare/application-kernel';
import type { Booking } from '@propsquare/domain-bookings';
import { domainError, err, ok, type Actor } from '@propsquare/shared-kernel';
import { auditDenialAfter, enterBooking } from './access';
import { toBookingDto, type BookingDto } from './dto';
import type { BookingsDeps, R } from './ports';

export interface BlackoutImpactQuery {
  readonly limit: number;
  readonly cursor?: string | undefined;
}

/**
 * OQ-53: the bookings that a blackout affects, for staff to review. Read only: nothing is changed or cancelled and no
 * event is written. Staff only (`booking:read` unrestricted); a consumer is refused before the blackout is read.
 */
export class BlackoutImpactService {
  constructor(private readonly d: BookingsDeps) {}

  async list(
    actor: Actor,
    propertyId: string,
    amenityId: string,
    blackoutId: string,
    q: BlackoutImpactQuery,
    meta: RequestMeta,
  ): R<Page<BookingDto>> {
    const e = await enterBooking(this.d, actor, propertyId, 'booking:read', meta, {
      type: 'amenity_blackout',
      id: blackoutId,
    });
    if (!e.ok) return e;
    if (e.value.own) {
      return err(
        domainError('FORBIDDEN', 'You do not have permission for this action', [{ permission: 'booking:read' }]),
      );
    }
    return auditDenialAfter(this.d, actor, 'booking:read', e.value, propertyId, meta, async (deny) => {
      const now = this.d.clock.now();
      const found = await this.d.uow.run(
        { tenantId: e.value.tenantId, propertyId, userId: actor.userId },
        async (tx): Promise<Page<Booking> | null> => {
          const amenity = await tx.amenities.get(amenityId);
          const blackout = amenity ? await tx.blackouts.get(blackoutId) : null;
          if (!blackout || blackout.amenityId !== amenityId) return null;
          return tx.bookings.affectedByBlackout(
            { amenityId, from: blackout.startsAt, to: blackout.endsAt, now },
            { limit: q.limit, ...(q.cursor ? { cursor: q.cursor } : {}) },
          );
        },
      );
      if (!found) return deny({ type: 'amenity_blackout', id: blackoutId });
      return ok({ items: found.items.map((b) => toBookingDto(b)), nextCursor: found.nextCursor });
    });
  }
}
