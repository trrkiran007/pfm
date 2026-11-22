import { isBlockingBooking } from './availability';
import type { BookingState } from './booking-state';
import type { Blackout } from './schedule';

/** The part of a booking that the OQ-53 affected list needs: its own time, not its buffered range. */
export interface AffectedCandidate {
  readonly id: string;
  readonly startsAt: Date;
  readonly endsAt: Date;
  readonly status: BookingState;
  readonly holdExpiresAt: Date | null;
}

/**
 * OQ-53: a booking is affected by a blackout when it still blocks its slot (held and not lapsed, pending approval,
 * confirmed or checked in) and its own period overlaps the blackout, half-open, buffers excluded (OQ-49).
 * Pure: the caller passes `now`. Nothing is changed by this predicate.
 */
export function isAffectedByBlackout(candidate: AffectedCandidate, blackout: Blackout, now: Date): boolean {
  const blocks = isBlockingBooking(
    {
      startsAt: candidate.startsAt,
      blockedUntil: candidate.endsAt,
      headCount: 0,
      status: candidate.status,
      holdExpiresAt: candidate.holdExpiresAt,
      exclusive: true,
    },
    now,
  );
  if (!blocks) return false;
  return (
    candidate.startsAt.getTime() < blackout.endsAt.getTime() && blackout.startsAt.getTime() < candidate.endsAt.getTime()
  );
}

/** OQ-53: the bookings a blackout affects, in input order. Returns the same objects; it does not mutate them. */
export function bookingsAffectedByBlackout<T extends AffectedCandidate>(
  bookings: readonly T[],
  blackout: Blackout,
  now: Date,
): T[] {
  return bookings.filter((b) => isAffectedByBlackout(b, blackout, now));
}
