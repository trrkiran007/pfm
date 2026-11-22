import { describe, expect, it } from 'vitest';
import { DEFAULT_BOOKING_SETTINGS, validateBookingSettings } from './settings';

describe('BKG-10 reminder offsets per property', () => {
  it('BKG-10: reminders default to 24 hours and 2 hours before start', () => {
    expect(DEFAULT_BOOKING_SETTINGS.reminderOffsetsHours).toEqual([24, 2]);
  });

  it('BKG-10: offsets are configurable: 1 to 168 hours, unique, at most ten, returned from the largest', () => {
    const r = validateBookingSettings({ ...DEFAULT_BOOKING_SETTINGS, reminderOffsetsHours: [2, 48, 24] });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.reminderOffsetsHours).toEqual([48, 24, 2]);
    expect(validateBookingSettings({ ...DEFAULT_BOOKING_SETTINGS, reminderOffsetsHours: [0] }).ok).toBe(false);
    expect(validateBookingSettings({ ...DEFAULT_BOOKING_SETTINGS, reminderOffsetsHours: [169] }).ok).toBe(false);
    expect(validateBookingSettings({ ...DEFAULT_BOOKING_SETTINGS, reminderOffsetsHours: [24, 24] }).ok).toBe(false);
    expect(
      validateBookingSettings({
        ...DEFAULT_BOOKING_SETTINGS,
        reminderOffsetsHours: Array(11)
          .fill(0)
          .map((_, i) => i + 1),
      }).ok,
    ).toBe(false);
  });
});

describe('BKG-11 grace period and BKG-04 hold period', () => {
  it('BKG-11: the no-show grace period defaults to 30 minutes and is 0 to 1440 minutes', () => {
    expect(DEFAULT_BOOKING_SETTINGS.graceMinutes).toBe(30);
    expect(validateBookingSettings({ ...DEFAULT_BOOKING_SETTINGS, graceMinutes: 1441 }).ok).toBe(false);
    expect(validateBookingSettings({ ...DEFAULT_BOOKING_SETTINGS, graceMinutes: 0 }).ok).toBe(true);
  });

  it('BKG-04: a paid hold lasts 10 minutes by default and 1 to 60 minutes when configured', () => {
    expect(DEFAULT_BOOKING_SETTINGS.holdMinutes).toBe(10);
    expect(validateBookingSettings({ ...DEFAULT_BOOKING_SETTINGS, holdMinutes: 0 }).ok).toBe(false);
    expect(validateBookingSettings({ ...DEFAULT_BOOKING_SETTINGS, holdMinutes: 61 }).ok).toBe(false);
  });
});
