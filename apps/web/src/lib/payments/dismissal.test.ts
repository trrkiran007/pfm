import { describe, expect, it } from 'vitest';
import messages from '../../messages/en.json';
import { dismissalHelpKey, dismissalNoticeKey, dismissalView, myPaymentRequest, type MyPayment } from './dismissal';

/**
 * I6 slice 0 web (OQ-183, PAY-01, PAY-03, API-04, ADR-0008): after a dismissed checkout the Razorpay checkout page and the
 * return page read the payment from the server (`GET /me/payments/{paymentId}`) and show its state; the "nothing was charged"
 * fallback stays only when the server has no such payment (404). The client never decides a payment's state. Pure helpers.
 */
const PAYMENT = '0196f4e0-7777-7fff-8aaa-000000000021';
const PROPERTY = '0196f4e0-7777-7fff-8aaa-000000000001';
const keys = messages as Record<string, string>;
const payment: MyPayment = {
  id: PAYMENT,
  propertyId: PROPERTY,
  accountId: '0196f4e0-7777-7fff-8aaa-000000000020',
  mode: 'online',
  state: 'initiated',
  amountMinor: 118000,
  currency: 'INR',
  paymentDate: '2026-11-26',
  allocations: [],
  receipt: null,
};

describe('OQ-183 the read after a dismissed checkout', () => {
  it('ADR-0008: the request names the payment by its id and the property; anything else is refused', () => {
    expect(myPaymentRequest(PAYMENT, PROPERTY)).toEqual({
      params: { path: { paymentId: PAYMENT }, query: { propertyId: PROPERTY } },
    });
    expect(() => myPaymentRequest('RCT/2627/000001', PROPERTY)).toThrow();
    expect(() => myPaymentRequest(PAYMENT, 'not-a-uuid')).toThrow();
  });

  it('OQ-183: the server’s payment is shown; a 404 means no such payment (the fallback stays); anything else is an error', () => {
    expect(dismissalView({ data: payment, response: { status: 200 } })).toEqual({ kind: 'payment', payment });
    expect(dismissalView({ error: { error: { code: 'NOT_FOUND' } }, response: { status: 404 } })).toEqual({
      kind: 'none',
    });
    const failed = { error: { error: { code: 'FORBIDDEN' } }, response: { status: 403 } };
    expect(dismissalView(failed)).toEqual({ kind: 'error', error: failed.error });
    expect(dismissalView(null)).toEqual({ kind: 'error', error: { error: { code: 'NETWORK' } } });
  });

  it('OQ-183 / F10: without a payment (404) each page says the payment was not found here, never that nothing was charged; with one it says what the server has', () => {
    expect(dismissalNoticeKey('checkout', { kind: 'none' })).toBe('payments.checkout.notFoundHere');
    expect(dismissalNoticeKey('checkout', { kind: 'payment', payment })).toBe('payments.checkout.dismissedState');
    expect(dismissalNoticeKey('return', { kind: 'none' })).toBe('payments.return.notFoundHere');
    expect(dismissalNoticeKey('return', { kind: 'payment', payment })).toBe('payments.return.dismissedState');
    expect(dismissalNoticeKey('checkout', { kind: 'error', error: null })).toBeNull();
  });

  it('PAY-03: an initiated payment is “not paid yet”, never “waiting for the gateway”; other states keep their usual help', () => {
    expect(dismissalHelpKey('initiated')).toBe('payments.checkout.notPaidYet');
    for (const state of ['success', 'failed', 'reversed', 'received', 'cleared'])
      expect(dismissalHelpKey(state), state).toBeNull();
  });

  it('NFR-15: every string the dismissal shows is in messages/en.json', () => {
    for (const key of [
      'payments.checkout.notFoundHere',
      'payments.checkout.dismissedState',
      'payments.checkout.notPaidYet',
      'payments.checkout.checking',
      'payments.return.notFoundHere',
      'payments.return.dismissedState',
    ])
      expect(keys[key], key).toBeTruthy();
    // The fallback says nothing was charged only where it stays: without a payment.
    expect(keys['payments.checkout.dismissedState']).not.toMatch(/nothing was charged/i);
  });

  it('OQ-183 / F10: a 404 may be another property’s payment, so its copy never says nothing was charged and points to My payments', () => {
    for (const key of ['payments.checkout.notFoundHere', 'payments.return.notFoundHere']) {
      expect(keys[key], key).not.toMatch(/nothing was charged|not charged|no money/i);
      expect(keys[key], key).toMatch(/not find this payment here/i);
      expect(keys[key], key).toContain(keys['payments.mine.title']);
    }
  });

  it('OQ-183 / F10: “not paid yet” names no invoice (a booking payment has none)', () => {
    expect(keys['payments.checkout.notPaidYet']).not.toMatch(/invoice/i);
    expect(keys['payments.checkout.notPaidYet']).toMatch(/not been made yet/i);
  });
});
