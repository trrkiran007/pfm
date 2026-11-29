import { describe, expect, it } from 'vitest';
import {
  captureDisposition,
  DEFAULT_ONLINE_ORDER_VALIDITY_MINUTES,
  gatewayCaptureTransition,
  gatewayEventKind,
  MAX_ONLINE_ORDER_VALIDITY_MINUTES,
  MIN_ONLINE_ORDER_VALIDITY_MINUTES,
  onlineOrderExpired,
  orderRefIsOurs,
  sweepDecision,
  validOnlineOrderValidity,
} from './online-payment';

/**
 * I5 slice 4 fix pass, domain (OQ-141, OQ-142, OQ-146; ADR-0011 addendum C): an attempt failure never fails an order; an order
 * fails only when its validity window has passed and the gateway confirms it unpaid; a capture moves `initiated` or `failed` to
 * `success` from gateway truth; a second capture or a different amount is its own payment (advance, flagged); an event whose
 * order notes are not ours is ignored. Pure functions, synthetic values only.
 */
const P = '0196f4e0-7777-7fff-8aaa-000000000001';
const Q = '0196f4e0-7777-7fff-8aaa-000000000002';
const PAY = '0196f4e0-7777-7fff-8aaa-000000000041';

describe('OQ-141 the validity window of an online order (stored setting online_order_validity_minutes)', () => {
  it('OQ-141: the default is 24 hours (1440 minutes), accepted from 15 minutes to 7 days', () => {
    expect(DEFAULT_ONLINE_ORDER_VALIDITY_MINUTES).toBe(1440);
    expect([MIN_ONLINE_ORDER_VALIDITY_MINUTES, MAX_ONLINE_ORDER_VALIDITY_MINUTES]).toEqual([15, 10_080]);
    for (const v of [15, 1440, 10_080]) expect(validOnlineOrderValidity(v)).toBe(true);
    for (const v of [14, 10_081, 1.5, -1, Number.NaN]) expect(validOnlineOrderValidity(v)).toBe(false);
  });

  it('OQ-141: an order is expired from the instant its window has passed, not before', () => {
    const created = new Date('2026-11-27T10:00:00.000Z');
    expect(onlineOrderExpired(created, new Date('2026-11-28T09:59:59.999Z'), 1440)).toBe(false);
    expect(onlineOrderExpired(created, new Date('2026-11-28T10:00:00.000Z'), 1440)).toBe(true);
    expect(onlineOrderExpired(created, new Date('2026-11-27T10:15:00.000Z'), 15)).toBe(true);
  });
});

describe('OQ-141 / ADR-0011 addendum C a capture from gateway truth', () => {
  it('ADR-0011 addendum C: initiated and failed move to success on a verified capture', () => {
    for (const state of ['initiated', 'failed'] as const)
      expect(gatewayCaptureTransition({ channel: 'online', state })).toEqual({ ok: true, value: 'success' });
  });

  it('ADR-0011 addendum C: success and reversed take no capture; an offline payment never does (INVALID_STATE)', () => {
    for (const p of [
      { channel: 'online', state: 'success' },
      { channel: 'online', state: 'reversed' },
      { channel: 'offline', state: 'pending_confirmation' },
      { channel: 'offline', state: 'success' },
    ] as const) {
      const r = gatewayCaptureTransition(p);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
    }
  });

  it('OQ-141: payment.failed is an attempt (never the order); payment.captured and order.paid carry a capture', () => {
    expect(gatewayEventKind('payment.failed', true)).toBe('attempt_failed');
    expect(gatewayEventKind('payment.captured', true)).toBe('capture');
    expect(gatewayEventKind('order.paid', true)).toBe('capture');
    for (const [t, has] of [
      ['payment.captured', false],
      ['payment.authorized', true],
      ['refund.created', true],
      ['payment.failed', false],
    ] as const)
      expect(gatewayEventKind(t, has)).toBe('other');
  });
});

describe('OQ-142 captured money always reaches the ledger', () => {
  const base = {
    recordedGatewayPaymentId: null,
    orderAmountMinor: 118_000n,
    captured: { paymentId: 'pay_SYNTH00000001', amountMinor: 118_000n, currency: 'INR' },
  };

  it('OQ-142: the order amount captured on an initiated or failed order posts the order payment', () => {
    for (const state of ['initiated', 'failed'] as const)
      expect(captureDisposition({ ...base, state })).toBe('post_order');
  });

  it('BR-PAY-02: the capture already recorded on the payment is a duplicate', () => {
    expect(captureDisposition({ ...base, state: 'success', recordedGatewayPaymentId: 'pay_SYNTH00000001' })).toBe(
      'duplicate',
    );
  });

  it('OQ-142: a different amount or currency is its own payment (amount_mismatch), whatever the state', () => {
    for (const state of ['initiated', 'failed', 'success'] as const) {
      expect(captureDisposition({ ...base, state, captured: { ...base.captured, amountMinor: 100_000n } })).toBe(
        'amount_mismatch',
      );
      expect(captureDisposition({ ...base, state, captured: { ...base.captured, currency: 'USD' } })).toBe(
        'amount_mismatch',
      );
    }
  });

  it('OQ-142: another capture of an order already paid (or reversed) is its own payment (second_capture)', () => {
    for (const state of ['success', 'reversed'] as const)
      expect(captureDisposition({ ...base, state, recordedGatewayPaymentId: 'pay_SYNTH00000009' })).toBe(
        'second_capture',
      );
  });
});

describe('OQ-141 the sweep decides from the gateway, never from our clock alone', () => {
  it('OQ-141: a captured payment not yet posted is applied (the first one in the gateway list)', () => {
    expect(
      sweepDecision({
        orderStatus: 'paid',
        payments: [
          { paymentId: 'pay_SYNTH00000001', status: 'failed' },
          { paymentId: 'pay_SYNTH00000002', status: 'captured' },
          { paymentId: 'pay_SYNTH00000003', status: 'captured' },
        ],
        postedGatewayPaymentIds: [],
      }),
    ).toEqual({ kind: 'capture', paymentId: 'pay_SYNTH00000002' });
  });

  it('OQ-141: an authorized payment waits (the gateway may still capture it)', () => {
    expect(
      sweepDecision({
        orderStatus: 'attempted',
        payments: [{ paymentId: 'pay_SYNTH00000001', status: 'authorized' }],
        postedGatewayPaymentIds: [],
      }),
    ).toEqual({ kind: 'wait', reason: 'authorized' });
  });

  it('OQ-141: no capture, only failed attempts, an unknown order, or captures already posted: the order fails', () => {
    for (const input of [
      { orderStatus: 'attempted', payments: [{ paymentId: 'pay_SYNTH00000001', status: 'failed' }] },
      { orderStatus: 'created', payments: [] },
      { orderStatus: null, payments: [] },
      { orderStatus: 'paid', payments: [{ paymentId: 'pay_SYNTH00000001', status: 'captured' }] },
    ])
      expect(sweepDecision({ ...input, postedGatewayPaymentIds: ['pay_SYNTH00000001'] })).toEqual({ kind: 'fail' });
  });
});

describe('OQ-146 shared merchant accounts: an order whose notes are not ours is ignored', () => {
  it('OQ-146: our notes name a payment id and this property', () => {
    expect(orderRefIsOurs({ paymentId: PAY, propertyId: P }, P)).toBe(true);
  });

  it('OQ-146: another property, missing or malformed notes are not ours', () => {
    for (const ref of [
      { paymentId: PAY, propertyId: Q },
      { paymentId: null, propertyId: P },
      { paymentId: 'synthetic', propertyId: P },
      { paymentId: PAY, propertyId: null },
      null,
    ])
      expect(orderRefIsOurs(ref, P)).toBe(false);
  });
});
