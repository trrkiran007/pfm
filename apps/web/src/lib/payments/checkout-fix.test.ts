import { describe, expect, it } from 'vitest';
import { razorpayBookingReturn } from '../bookings/paid';
import { parseRazorpayFragment, razorpayCheckoutPath } from './checkout';

/**
 * I6 slice 10 fix (PAY-01, PAY-03, OQ-218, ADR-0008; arch M2, ct M4, mutants 37 and 38): the Razorpay checkout page of a booking
 * order knows its booking (an optional booking id in the fragment, a UUID or nothing) and, once the server verified the payment,
 * goes to the booking's return page. Invoice payments carry no booking id and stay on the I5 page. Synthetic values only.
 */
const PAYMENT = '0196f4e0-7777-7fff-8aaa-000000000051';
const BOOKING = '0196f4e0-7777-7fff-8aaa-000000000052';
const KEY = 'rzp_test_SYNTH0002';
const ORDER = 'order_SYNTH0000002';

describe('PAY-01 / ADR-0008 the booking id in the Razorpay checkout fragment', () => {
  it('ADR-0008: a booking order carries its booking id; the page reads it back', () => {
    const path = razorpayCheckoutPath(PAYMENT, { keyId: KEY, orderId: ORDER }, null, 300, BOOKING);
    expect(path).toBe(
      `/app/my-billing/payments/${PAYMENT}/checkout#key_id=${KEY}&order_id=${ORDER}&timeout=300&booking_id=${BOOKING}`,
    );
    expect(parseRazorpayFragment(path.split('#')[1]!)).toEqual({
      keyId: KEY,
      orderId: ORDER,
      timeoutSeconds: 300,
      bookingId: BOOKING,
    });
  });

  it('ADR-0008: a booking id that is not a UUID is never written and is dropped when read', () => {
    expect(() => razorpayCheckoutPath(PAYMENT, { keyId: KEY, orderId: ORDER }, null, 300, 'RCT/2026/1')).toThrow();
    expect(parseRazorpayFragment(`#key_id=${KEY}&order_id=${ORDER}&booking_id=RCT-1`)).toEqual({
      keyId: KEY,
      orderId: ORDER,
    });
  });

  it('PAY-01: an invoice payment carries no booking id (I5 unchanged)', () => {
    expect(razorpayCheckoutPath(PAYMENT, { keyId: KEY, orderId: ORDER })).toBe(
      `/app/my-billing/payments/${PAYMENT}/checkout#key_id=${KEY}&order_id=${ORDER}`,
    );
  });

  it('OQ-218 (mutants 37, 38): a fractional or negative timeout is not written', () => {
    for (const t of [1.5, -5, 0, Number.NaN])
      expect(razorpayCheckoutPath(PAYMENT, { keyId: KEY, orderId: ORDER }, null, t)).not.toContain('timeout');
  });
});

describe('PAY-03 arch M2: after the server verified a booking payment the checkout page goes to the booking return page', () => {
  it('PAY-03: with a booking id, the booking return page by ids; without one (an invoice), none', () => {
    expect(razorpayBookingReturn({ bookingId: BOOKING }, PAYMENT)).toBe(
      `/app/my-bookings/${BOOKING}/payments/${PAYMENT}/return`,
    );
    expect(razorpayBookingReturn({}, PAYMENT)).toBeNull();
    expect(razorpayBookingReturn(null, PAYMENT)).toBeNull();
  });
});
