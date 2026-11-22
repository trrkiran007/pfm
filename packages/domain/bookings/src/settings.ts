import type { DomainError, Result } from '@propsquare/shared-kernel';
import { Issues } from './errors';

/**
 * Booking settings of one property (BKG-10, BKG-11, BKG-04). Stored as data with the BRD defaults; never
 * hard-coded in a code path (CLAUDE.md section 1.12).
 */
export interface BookingSettings {
  readonly reminderOffsetsHours: readonly number[];
  readonly graceMinutes: number;
  readonly holdMinutes: number;
}

export const DEFAULT_BOOKING_SETTINGS: BookingSettings = {
  reminderOffsetsHours: [24, 2],
  graceMinutes: 30,
  holdMinutes: 10,
};

export function validateBookingSettings(s: BookingSettings): Result<BookingSettings, DomainError> {
  const issues = new Issues();
  const offsets = [...s.reminderOffsetsHours];
  if (offsets.length > 10) issues.add('reminderOffsetsHours', 'at most ten reminder offsets');
  if (offsets.some((h) => !Number.isInteger(h) || h < 1 || h > 168))
    issues.add('reminderOffsetsHours', 'each offset is 1 to 168 hours');
  if (new Set(offsets).size !== offsets.length) issues.add('reminderOffsetsHours', 'offsets must be unique');
  if (!Number.isInteger(s.graceMinutes) || s.graceMinutes < 0 || s.graceMinutes > 1440)
    issues.add('graceMinutes', 'must be 0 to 1440 minutes');
  if (!Number.isInteger(s.holdMinutes) || s.holdMinutes < 1 || s.holdMinutes > 60)
    issues.add('holdMinutes', 'must be 1 to 60 minutes');
  return issues.result({ ...s, reminderOffsetsHours: offsets.sort((a, b) => b - a) });
}
