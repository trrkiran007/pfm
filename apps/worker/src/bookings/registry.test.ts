import { BookingEvents } from '@propsquare/application-bookings';
import { BOOKINGS_EVENT_SCHEMAS, EVENT_TYPE_RE } from '@propsquare/contracts';
import { describe, expect, it } from 'vitest';

/** ADR-0006 / CLAUDE.md section 9: every event the bookings context emits has a versioned payload schema. */
describe('ADR-0006 bookings event registry', () => {
  it('ADR-0006: Given every bookings event type the context emits, When looked up, Then each has a payload schema and a valid type name', () => {
    for (const type of Object.values(BookingEvents)) {
      expect(BOOKINGS_EVENT_SCHEMAS[type], type).toBeDefined();
      expect(EVENT_TYPE_RE.test(type), type).toBe(true);
    }
  });
});
