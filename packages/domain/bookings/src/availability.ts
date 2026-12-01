import { addDays, compareLocalDate, localDateInZone } from '@propsquare/shared-kernel';
import { overlapsAnyBlackout, type Blackout } from './schedule';
import type { AmenityStatus, BookingMode } from './amenity';
import type { Slot } from './slots';

export type BookingStatus =
  | 'held'
  | 'pending_approval'
  | 'confirmed'
  | 'checked_in'
  | 'completed'
  | 'no_show'
  | 'cancelled'
  | 'rejected'
  | 'expired';

/** The part of a booking that availability needs. `blockedUntil` includes the buffer (BR-BKG-01). */
export interface ActiveBooking {
  /** I6 slice 4 (OQ-09): the booking's id, when the reader knows it (a late payment re-check excludes its own booking). */
  readonly id?: string;
  readonly startsAt: Date;
  readonly blockedUntil: Date;
  readonly headCount: number;
  readonly status: BookingStatus;
  readonly holdExpiresAt: Date | null;
  readonly exclusive: boolean;
}

export type SlotState = 'free' | 'taken' | 'unavailable';
export type UnavailableReason = 'past' | 'too_soon' | 'outside_window' | 'blackout' | 'maintenance' | 'not_bookable';

export interface SlotView {
  readonly startsAt: Date;
  readonly endsAt: Date;
  readonly state: SlotState;
  readonly reason: UnavailableReason | null;
  /** Shared amenities only: seats still free in this slot. */
  readonly remainingCapacity: number | null;
}

/**
 * A booking blocks time while it is held (and the hold has not lapsed), pending approval, confirmed or checked in
 * (OQ-52). This mirrors the database exclusion constraint; an expired hold frees the slot even before a sweep runs
 * (BKG-04). Limits (BR-BKG-04) and closure cancellation use other sets; see the bookings infrastructure.
 */
export function isBlockingBooking(b: ActiveBooking, now: Date): boolean {
  if (b.status === 'pending_approval' || b.status === 'confirmed' || b.status === 'checked_in') return true;
  if (b.status === 'held') return b.holdExpiresAt === null || b.holdExpiresAt.getTime() > now.getTime();
  return false;
}

export interface AvailabilityInput {
  readonly slots: readonly Slot[];
  readonly now: Date;
  readonly zone: string;
  readonly mode: BookingMode;
  readonly capacity: number;
  readonly status: AmenityStatus;
  readonly limits: { readonly advanceWindowDays: number; readonly minNoticeMinutes: number };
  readonly blackouts: readonly Blackout[];
  readonly bookings: readonly ActiveBooking[];
}

const overlaps = (aStart: Date, aEnd: Date, bStart: Date, bEnd: Date) =>
  aStart.getTime() < bEnd.getTime() && bStart.getTime() < aEnd.getTime();

/**
 * BKG-01 / BKG-05 availability: each grid slot is free, taken or unavailable (with a reason). A slot's
 * blocked range is [start, end + buffer), the range a new booking on it would occupy. Exclusive slots are
 * taken by any overlapping blocking booking. Shared slots have the head count of overlapping bookings
 * subtracted from capacity (BR-BKG-02). Blackouts are checked against the slot itself.
 */
export function computeAvailability(input: AvailabilityInput): SlotView[] {
  const todayLocal = localDateInZone(input.now, input.zone);
  const lastBookableDay = addDays(todayLocal, input.limits.advanceWindowDays);
  const notBefore = input.now.getTime() + input.limits.minNoticeMinutes * 60_000;
  const live = input.bookings.filter((b) => isBlockingBooking(b, input.now));

  return input.slots.map((slot): SlotView => {
    const base = { startsAt: slot.startsAt, endsAt: slot.endsAt };
    const unavailable = (reason: UnavailableReason): SlotView => ({
      ...base,
      state: 'unavailable',
      reason,
      remainingCapacity: null,
    });
    if (input.status === 'under_maintenance') return unavailable('maintenance');
    if (input.status === 'hidden') return unavailable('not_bookable');
    if (slot.startsAt.getTime() < input.now.getTime()) return unavailable('past');
    if (slot.startsAt.getTime() < notBefore) return unavailable('too_soon');
    if (compareLocalDate(slot.localDate, lastBookableDay) > 0) return unavailable('outside_window');
    if (overlapsAnyBlackout(slot.startsAt, slot.endsAt, input.blackouts)) return unavailable('blackout');

    const used = live
      .filter((b) => overlaps(slot.startsAt, slot.blockedUntil, b.startsAt, b.blockedUntil))
      .reduce((sum, b) => sum + b.headCount, 0);
    if (input.mode === 'exclusive') {
      const taken = used > 0;
      return { ...base, state: taken ? 'taken' : 'free', reason: null, remainingCapacity: null };
    }
    const remaining = Math.max(0, input.capacity - used);
    return { ...base, state: remaining > 0 ? 'free' : 'taken', reason: null, remainingCapacity: remaining };
  });
}
