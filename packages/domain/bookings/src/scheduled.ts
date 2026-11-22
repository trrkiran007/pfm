import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import type { Booking } from './booking';
import { transitionBooking, type BookingState } from './booking-state';
import { BookingErrorCodes } from './errors';

/** The reminder row as the worker reads it (BKG-10, migration 0022). Instants only. */
export interface ReminderState {
  readonly dueAt: Date;
  readonly sentAt: Date | null;
  readonly cancelledAt: Date | null;
}

/**
 * What the reminder job does with one reminder row at `now` (BKG-10, pure, deterministic):
 * - `done`: already sent or voided, nothing to do;
 * - `wait`: not due yet, so never sent early;
 * - `void`: due, but the booking is no longer confirmed (cancelled, rejected, pending, expired, checked in), so no
 *   reminder is sent; the row is voided;
 * - `send`: due and the booking is still confirmed.
 */
export type ReminderDisposition = 'done' | 'wait' | 'void' | 'send';

export function reminderDisposition(
  reminder: ReminderState,
  bookingStatus: BookingState,
  now: Date,
): ReminderDisposition {
  if (reminder.sentAt !== null || reminder.cancelledAt !== null) return 'done';
  if (now.getTime() < reminder.dueAt.getTime()) return 'wait';
  return bookingStatus === 'confirmed' ? 'send' : 'void';
}

/**
 * BKG-04: a held booking whose hold has lapsed moves to `expired` (section 12, system trigger). The move is refused
 * when the booking is not held, when its hold has not lapsed at `now` (a booking confirmed meanwhile is untouched),
 * or when the caller's version is stale. Pure; the sweep runs it under the row lock.
 */
export function expireStaleHold(b: Booking, now: Date, expectedVersion: number): Result<Booking, DomainError> {
  if (b.version !== expectedVersion) {
    return err(domainError('VERSION_CONFLICT', 'The record was changed by someone else; reload and retry'));
  }
  if (b.status !== 'held' || b.holdExpiresAt === null) {
    return err(
      domainError(BookingErrorCodes.INVALID_STATE, 'Only a held booking with a hold can expire', [
        { entity: 'Booking', from: b.status },
      ]),
    );
  }
  if (now.getTime() < b.holdExpiresAt.getTime()) {
    return err(domainError(BookingErrorCodes.INVALID_STATE, 'The hold has not lapsed yet', [{ entity: 'Booking' }]));
  }
  const t = transitionBooking(b.status, 'expired', 'system');
  if (!t.ok) return err(t.error);
  return ok({ ...b, status: 'expired', version: b.version + 1 });
}
