import { describe, expect, it } from 'vitest';
import {
  BOOKINGS_EVENT_SCHEMAS,
  BookingLifecyclePayloadSchema,
  BookingCorePayloadSchema,
  ReminderDuePayloadSchema,
  AmenityClosedPayloadSchema,
} from './bookings';

const ID = '0195f3a0-0000-7000-8000-000000000001';
const OTHER = '0195f3a0-0000-7000-8000-000000000002';
const CORE = {
  bookingId: ID,
  amenityId: OTHER,
  memberId: ID,
  unitId: null,
  startsAt: '2026-11-23T04:30:00.000Z',
  endsAt: '2026-11-23T05:30:00.000Z',
  headCount: 1,
  status: 'confirmed',
  createdByKind: 'consumer',
};

describe('BKG-10 bookings event payload schemas (ADR-0006, additive contracts)', () => {
  it('BKG-10: Given a booking core payload, When it has identifiers and facts only, Then it parses', () => {
    expect(BookingCorePayloadSchema.parse(CORE)).toEqual(CORE);
  });

  it('BKG-10: Given a core payload with a free-text field, When it is parsed, Then the extra field is stripped (no PII travels)', () => {
    const parsed = BookingCorePayloadSchema.parse({ ...CORE, memberName: 'Asha' });
    expect(parsed).not.toHaveProperty('memberName');
  });

  it('BKG-08: Given a lifecycle payload with initiator and refund in paise, When parsed, Then refund is a digit string', () => {
    const parsed = BookingLifecyclePayloadSchema.parse({
      ...CORE,
      status: 'cancelled',
      cancelInitiator: 'property',
      refundMinor: '12000',
    });
    expect(parsed.refundMinor).toBe('12000');
    expect(() =>
      BookingLifecyclePayloadSchema.parse({
        ...CORE,
        status: 'cancelled',
        cancelInitiator: 'property',
        refundMinor: 120.5,
      }),
    ).toThrow();
  });

  it('BKG-10: Given a reminder-due payload, When the offset is outside 1 to 168 hours, Then it is rejected', () => {
    const base = {
      bookingId: ID,
      amenityId: OTHER,
      memberId: ID,
      startsAt: CORE.startsAt,
      endsAt: CORE.endsAt,
      offsetHours: 24,
    };
    expect(ReminderDuePayloadSchema.parse(base).offsetHours).toBe(24);
    expect(() => ReminderDuePayloadSchema.parse({ ...base, offsetHours: 0 })).toThrow();
    expect(() => ReminderDuePayloadSchema.parse({ ...base, offsetHours: 169 })).toThrow();
  });

  it('AMN-09: Given a closure payload, When it lists the cancelled bookings, Then each must be a UUID', () => {
    const closed = {
      amenityId: OTHER,
      blackoutId: ID,
      startsAt: CORE.startsAt,
      endsAt: CORE.endsAt,
      cancelledBookingIds: [ID],
    };
    expect(AmenityClosedPayloadSchema.parse(closed).cancelledBookingIds).toEqual([ID]);
    expect(() => AmenityClosedPayloadSchema.parse({ ...closed, cancelledBookingIds: ['not-a-uuid'] })).toThrow();
  });

  it('ADR-0006: Given the registry, When each bookings event type is looked up, Then every emitted type has a payload schema', () => {
    const types = [
      'bookings.booking.created.v1',
      'bookings.booking.confirmed.v1',
      'bookings.booking.pending-approval.v1',
      'bookings.booking.approved.v1',
      'bookings.booking.rejected.v1',
      'bookings.booking.cancelled.v1',
      'bookings.booking.checked-in.v1',
      'bookings.booking.completed.v1',
      'bookings.booking.no-show.v1',
      'bookings.booking.expired.v1',
      'bookings.booking.reminder-due.v1',
      'bookings.amenity.closed.v1',
    ];
    for (const t of types) expect(BOOKINGS_EVENT_SCHEMAS[t], t).toBeDefined();
  });
});
