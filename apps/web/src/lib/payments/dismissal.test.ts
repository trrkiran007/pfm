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

  it('OQ-183: the checkout page keeps “nothing was charged” only without a payment; with one it says what the server has', () => {
    expect(dismissalNoticeKey('checkout', { kind: 'none' })).toBe('payments.checkout.dismissed');
    expect(dismissalNoticeKey('checkout', { kind: 'payment', payment })).toBe('payments.checkout.dismissedState');
    expect(dismissalNoticeKey('return', { kind: 'none' })).toBe('payments.return.noCheckout');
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
      'payments.checkout.dismissed',
      'payments.checkout.dismissedState',
      'payments.checkout.notPaidYet',
      'payments.checkout.checking',
      'payments.return.noCheckout',
      'payments.return.dismissedState',
    ])
      expect(keys[key], key).toBeTruthy();
    // The fallback says nothing was charged only where it stays: without a payment.
    expect(keys['payments.checkout.dismissedState']).not.toMatch(/nothing was charged/i);
  });
});
