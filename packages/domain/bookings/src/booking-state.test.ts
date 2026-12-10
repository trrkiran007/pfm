import { describe, expect, it } from 'vitest';
import { BOOKING_STATES, transitionBooking, type BookingState } from './booking-state';

/** Section 12 booking machine, plus OQ-10 (held and pending cancel) and OQ-09 (expired to confirmed from the payment event). */
const LEGAL: ReadonlyArray<readonly [BookingState, BookingState]> = [
  ['held', 'confirmed'],
  ['held', 'pending_approval'],
  ['held', 'expired'],
  ['held', 'cancelled'],
  ['pending_approval', 'confirmed'],
  ['pending_approval', 'rejected'],
  ['pending_approval', 'cancelled'],
  ['confirmed', 'checked_in'],
  ['confirmed', 'cancelled'],
  ['confirmed', 'no_show'],
  ['checked_in', 'completed'],
];

const ALL_PAIRS = BOOKING_STATES.flatMap((from) => BOOKING_STATES.map((to) => [from, to] as const));
const isLegal = (from: BookingState, to: BookingState) => LEGAL.some(([f, t]) => f === from && t === to);
/** OQ-09 and OQ-256 (R18): expired to confirmed or to pending approval is legal only from the payment-event handler (I6). */
const PAYMENT_ONLY: ReadonlyArray<readonly [BookingState, BookingState]> = [
  ['expired', 'confirmed'],
  ['expired', 'pending_approval'],
];
const isPaymentOnly = (from: BookingState, to: BookingState) => PAYMENT_ONLY.some(([f, t]) => f === from && t === to);
const ILLEGAL = ALL_PAIRS.filter(([f, t]) => !isLegal(f, t) && !isPaymentOnly(f, t));

describe('BKG-08 / section 12: legal booking transitions', () => {
  it.each(LEGAL)('BKG-08 / section 12: %s -> %s is legal', (from, to) => {
    const r = transitionBooking(from, to);
    expect(r).toEqual({ ok: true, value: to });
  });

  it('OQ-09 / BR-BKG-03: expired -> confirmed is legal only from the payment event', () => {
    const r = transitionBooking('expired', 'confirmed', 'payment_event');
    expect(r).toEqual({ ok: true, value: 'confirmed' });
  });

  it('OQ-09: expired -> confirmed is INVALID_STATE for any other trigger', () => {
    const r = transitionBooking('expired', 'confirmed', 'staff');
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
  });

  it('OQ-09: the payment trigger does not open any other edge', () => {
    const r = transitionBooking('confirmed', 'cancelled', 'payment_event');
    expect(r.ok).toBe(true);
    const illegal = transitionBooking('checked_in', 'cancelled', 'payment_event');
    expect(!illegal.ok && illegal.error.code).toBe('INVALID_STATE');
  });
});

describe('OQ-256 / R18: expired -> pending_approval only from the payment event', () => {
  it('OQ-256 / R18: expired -> pending_approval is legal from the payment event', () => {
    expect(transitionBooking('expired', 'pending_approval', 'payment_event')).toEqual({
      ok: true,
      value: 'pending_approval',
    });
  });

  it.each(['staff', 'consumer', 'system'] as const)(
    'OQ-256 / R18: expired -> pending_approval (and expired -> confirmed) is INVALID_STATE for the %s trigger',
    (trigger) => {
      for (const to of ['pending_approval', 'confirmed'] as const) {
        const r = transitionBooking('expired', to, trigger);
        expect(!r.ok && r.error.code, `${trigger}: expired -> ${to}`).toBe('INVALID_STATE');
      }
    },
  );

  it('OQ-256 / R18: the payment trigger opens no other edge out of expired', () => {
    for (const to of BOOKING_STATES)
      if (to !== 'confirmed' && to !== 'pending_approval')
        expect(transitionBooking('expired', to, 'payment_event').ok, `expired -> ${to}`).toBe(false);
  });
});

describe('section 12: illegal booking transitions return INVALID_STATE (409)', () => {
  it.each(ILLEGAL)('section 12: %s -> %s is illegal', (from, to) => {
    const r = transitionBooking(from, to);
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
  });

  it('section 12: terminal states have no outgoing transition', () => {
    for (const terminal of ['completed', 'no_show', 'cancelled', 'rejected'] as const) {
      for (const to of BOOKING_STATES) {
        expect(transitionBooking(terminal, to).ok, `${terminal} -> ${to}`).toBe(false);
      }
    }
  });

  it('section 12: a self-transition is never legal', () => {
    for (const s of BOOKING_STATES) expect(transitionBooking(s, s).ok).toBe(false);
  });
});
