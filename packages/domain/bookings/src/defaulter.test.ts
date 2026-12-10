import { localDateInZone, parseLocalDate, type LocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import {
  BookingErrorCodes,
  createBooking,
  defaulterBlocked,
  defaulterOverrideReason,
  defaulterStandingUnavailable,
  defaulterStatus,
  isDefaulter,
  type NewBookingInput,
} from './index';

/**
 * I6 slice 7 (BR-BKG-06, AMN-05, OQ-20, OQ-219): the defaulter rule. A booking's account is a defaulter when its oldest
 * `is_overdue` invoice's due date is more than N days before today, on property-local calendar dates (never instants). Overdue by
 * exactly N days is not blocked; N + 1 is. N is the amenity's stored setting (1 to 365 since I3, so the smallest N is 1). The
 * staff override reason is trimmed and 1 to 300 characters (the 0092 column check counts characters, not UTF-16 units). Pure;
 * synthetic values.
 */
const d = (s: string): LocalDate => parseLocalDate(s);
const standing = (due: string | null) => ({ oldestOverdueDueDate: due === null ? null : d(due) });

describe('BR-BKG-06 / OQ-219 the defaulter boundary on property-local dates', () => {
  it.each([
    // [N, oldest overdue due date, today, days overdue, blocked]
    [60, '2026-10-04', '2026-12-02', 59, false], // N - 1
    [60, '2026-10-03', '2026-12-02', 60, false], // exactly N: not blocked
    [60, '2026-10-02', '2026-12-02', 61, true], // N + 1: blocked
    [1, '2026-12-01', '2026-12-02', 1, false], // the minimum N (1): overdue by 1 day is not blocked
    [1, '2026-11-30', '2026-12-02', 2, true], // the minimum N (1): overdue by 2 days is blocked
    [365, '2025-12-02', '2026-12-02', 365, false],
    [365, '2025-12-01', '2026-12-02', 366, true],
  ] as const)(
    'BR-BKG-06: N = %i, due %s, today %s: %i days overdue, blocked %s (exactly N is not blocked, N + 1 is)',
    (n, due, today, days, blocked) => {
      expect(defaulterStatus(standing(due), n, d(today))).toEqual({ blocked, daysOverdue: days });
      expect(isDefaulter(standing(due), n, d(today))).toBe(blocked);
    },
  );

  it('BR-BKG-06: across a month end (31 Oct to 30 Nov is 30 days) and a year end (31 Dec to 1 Mar is 60 days)', () => {
    expect(defaulterStatus(standing('2026-10-31'), 30, d('2026-11-30'))).toEqual({ blocked: false, daysOverdue: 30 });
    expect(defaulterStatus(standing('2026-10-31'), 30, d('2026-12-01'))).toEqual({ blocked: true, daysOverdue: 31 });
    expect(defaulterStatus(standing('2026-12-31'), 60, d('2027-03-01'))).toEqual({ blocked: false, daysOverdue: 60 });
    expect(defaulterStatus(standing('2026-12-31'), 60, d('2027-03-02'))).toEqual({ blocked: true, daysOverdue: 61 });
    // A leap year: 31 Dec 2027 to 1 Mar 2028 is 61 days.
    expect(defaulterStatus(standing('2027-12-31'), 60, d('2028-03-01'))).toEqual({ blocked: true, daysOverdue: 61 });
  });

  it('BR-BKG-06 / BR-BIL-06: the property day decides, never the UTC instant: 18:29Z and 18:30Z on one UTC day are two IST days', () => {
    const due = standing('2026-10-03');
    const beforeMidnightIst = localDateInZone(new Date('2026-12-02T18:29:59Z'), 'Asia/Kolkata');
    const afterMidnightIst = localDateInZone(new Date('2026-12-02T18:30:00Z'), 'Asia/Kolkata');
    expect(beforeMidnightIst).toBe('2026-12-02');
    expect(afterMidnightIst).toBe('2026-12-03');
    expect(defaulterStatus(due, 60, beforeMidnightIst)).toEqual({ blocked: false, daysOverdue: 60 });
    expect(defaulterStatus(due, 60, afterMidnightIst)).toEqual({ blocked: true, daysOverdue: 61 });
  });

  it('BR-BKG-06: an account with nothing overdue is never a defaulter (0 days)', () => {
    expect(defaulterStatus(standing(null), 1, d('2026-12-02'))).toEqual({ blocked: false, daysOverdue: 0 });
    expect(isDefaulter(standing(null), 1, d('2026-12-02'))).toBe(false);
  });

  it('BR-BIL-06: a due date on or after today is not overdue at all (0 days, never negative)', () => {
    expect(defaulterStatus(standing('2026-12-02'), 1, d('2026-12-02'))).toEqual({ blocked: false, daysOverdue: 0 });
    expect(defaulterStatus(standing('2026-12-09'), 1, d('2026-12-02'))).toEqual({ blocked: false, daysOverdue: 0 });
  });
});

describe('BR-BKG-06 / OQ-219 the staff override reason (1 to 300 characters, trimmed)', () => {
  it('OQ-219: a reason is trimmed and kept', () => {
    expect(defaulterOverrideReason('  Dues cleared by cheque today  ')).toEqual({
      ok: true,
      value: 'Dues cleared by cheque today',
    });
  });

  it('OQ-219: 1 and 300 characters are accepted; 301 is refused', () => {
    expect(defaulterOverrideReason('x')).toEqual({ ok: true, value: 'x' });
    expect(defaulterOverrideReason('y'.repeat(300))).toEqual({ ok: true, value: 'y'.repeat(300) });
    const long = defaulterOverrideReason('z'.repeat(301));
    expect(long.ok).toBe(false);
    if (!long.ok) {
      expect(long.error.code).toBe(BookingErrorCodes.VALIDATION_FAILED);
      expect(long.error.details).toEqual([
        { field: 'defaulterOverrideReason', message: 'must be 1 to 300 characters' },
      ]);
    }
  });

  it('OQ-219: empty or only white space is refused (400 on defaulterOverrideReason)', () => {
    for (const raw of ['', '   ', '\n\t']) {
      const r = defaulterOverrideReason(raw);
      expect(r.ok, JSON.stringify(raw)).toBe(false);
      if (!r.ok) expect(r.error.details?.[0]).toMatchObject({ field: 'defaulterOverrideReason' });
    }
  });

  it('OQ-219: the length counts characters as the database does (300 emoji pass, 301 do not)', () => {
    expect(defaulterOverrideReason('\u{1F600}'.repeat(300)).ok).toBe(true);
    expect(defaulterOverrideReason('\u{1F600}'.repeat(301)).ok).toBe(false);
  });
});

describe('BR-BKG-06 the refusals carry no amount and no invoice number (ADR-0008)', () => {
  it('BR-BKG-06: blocked is 422 BOOKING_DEFAULTER_BLOCKED with the days overdue only', () => {
    const e = defaulterBlocked(61);
    expect(e.code).toBe('BOOKING_DEFAULTER_BLOCKED');
    expect(BookingErrorCodes.BOOKING_DEFAULTER_BLOCKED).toBe('BOOKING_DEFAULTER_BLOCKED');
    expect(e.details).toEqual([{ field: 'reason', code: 'account_overdue', daysOverdue: 61 }]);
  });

  it('OQ-219: the standing could not be read: the same code, a distinct detail, no days', () => {
    const e = defaulterStandingUnavailable();
    expect(e.code).toBe('BOOKING_DEFAULTER_BLOCKED');
    expect(e.details).toEqual([{ field: 'reason', code: 'standing_unavailable' }]);
  });
});

describe('BR-BKG-06 / OQ-219 the booking keeps the override reason it was created with', () => {
  const input: NewBookingInput = {
    id: '0195f3a0-0000-7000-8000-000000000701',
    tenantId: '0195f3a0-0000-7000-8000-0000000007aa',
    propertyId: '0195f3a0-0000-7000-8000-0000000007bb',
    amenityId: '0195f3a0-0000-7000-8000-0000000007cc',
    unitId: '0195f3a0-0000-7000-8000-0000000007dd',
    memberId: '0195f3a0-0000-7000-8000-0000000007ee',
    startsAt: new Date('2026-12-14T04:30:00Z'),
    endsAt: new Date('2026-12-14T05:30:00Z'),
    blockedUntil: new Date('2026-12-14T05:30:00Z'),
    headCount: 1,
    exclusive: true,
    approvalMode: 'auto_confirm',
    feeMinor: 0n,
    taxMinor: 0n,
    depositMinor: 0n,
    currency: 'INR',
    termsHash: 'a'.repeat(64),
    canonicalTerms: '{}',
    cancellationTiers: [],
    amenitySnapshot: { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'auto_confirm' },
    createdByKind: 'staff',
  };

  it('OQ-219: a staff override stores its reason on the booking', () => {
    const r = createBooking({ ...input, defaulterOverrideReason: 'Dues cleared by cheque today' });
    expect(r.ok && r.value.defaulterOverrideReason).toBe('Dues cleared by cheque today');
  });

  it('OQ-219: a booking without an override carries no reason key (bookings before slice 7 are unchanged)', () => {
    const r = createBooking(input);
    expect(r.ok && 'defaulterOverrideReason' in r.value).toBe(false);
  });

  it('OQ-219: a consumer booking never carries an override reason (refused as invalid)', () => {
    const r = createBooking({ ...input, createdByKind: 'consumer', defaulterOverrideReason: 'x' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.details?.[0]).toMatchObject({ field: 'defaulterOverrideReason' });
  });
});
