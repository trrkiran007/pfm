import { describe, expect, it } from 'vitest';
import { localInZoneToInstant, zoneOffsetMinutes } from './zoned-time';

/** BR-MNY-06 / BKG timezone: local times are the property's, converted to instants on the client for display only. */
describe('property-timezone conversion for staff and consumer times', () => {
  it('BKG: Asia/Kolkata has a fixed +05:30 offset', () => {
    expect(zoneOffsetMinutes('2026-12-07T10:00', 'Asia/Kolkata')).toBe(330);
  });

  it('BKG: a local wall time in Asia/Kolkata converts to the UTC instant', () => {
    expect(localInZoneToInstant('2026-12-07T10:30', 'Asia/Kolkata')).toBe('2026-12-07T05:00:00.000Z');
  });

  it('BKG: a non-IST zone follows its own offset (New York in January is UTC-5)', () => {
    expect(localInZoneToInstant('2026-01-15T09:00', 'America/New_York')).toBe('2026-01-15T14:00:00.000Z');
  });
});
