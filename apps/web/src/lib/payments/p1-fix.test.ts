import { describe, expect, it } from 'vitest';
import { canCopyReceipts, canReadReceipts } from './access';
import { parseRazorpayFragment, razorpayCheckoutPath } from './checkout';
import { isFlaggedOutcome, quoteKeyOf, quoteLineFor } from './p1';
import { openRazorpay, razorpayMethodConfig, type RazorpayConstructor, type RazorpayOptions } from './razorpay';

/**
 * I5 slice 9 fix, web helpers (owner rulings R3, R6, R7; coordinator defaults C1, C10; 2026-11-29). Convenience only: the server
 * authorises every request and computes every fee (BR-ACC-01, API-04). The auditor reads copies but sees no copy buttons (R3);
 * awaiting_settlement is not flagged, non_payment_entry is (R6, R7); a fee line is shown only for the amount and method it was
 * quoted for, so it clears when either changes (C10); the checkout opens for the order's restricted method only (C1). Synthetic
 * values only.
 */
const PAYMENT = '0196f4e0-0000-7000-8000-0000000000a1';
const quote = {
  invoiceId: PAYMENT,
  amountMinor: 118_000,
  currency: 'INR' as const,
  methodRequired: true,
  methods: [
    { method: 'card' as const, bearer: 'payer' as const, convenienceFeeMinor: 2_360, orderAmountMinor: 120_360 },
    { method: 'upi' as const, bearer: 'property' as const, convenienceFeeMinor: 0, orderAmountMinor: 118_000 },
  ],
};

describe('R3 the copy buttons', () => {
  it('R3: the staff roles that act on receipts see the copy buttons; the auditor reads receipts but sees none; the consumer none', () => {
    for (const r of ['TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT', 'FRONT_DESK'])
      expect(canCopyReceipts([r]), r).toBe(true);
    expect(canCopyReceipts(['AUDITOR'])).toBe(false);
    expect(canReadReceipts(['AUDITOR'])).toBe(true);
    expect(canCopyReceipts(['CONSUMER'])).toBe(false);
  });
});

describe('R6 R7 the flagged outcomes', () => {
  it('R6 / R7: awaiting_settlement is not flagged; non_payment_entry is', () => {
    expect(isFlaggedOutcome('awaiting_settlement')).toBe(false);
    expect(isFlaggedOutcome('non_payment_entry')).toBe(true);
  });
});

describe('C10 the fee quote clears on an amount or method change', () => {
  it('C10: a line is shown only for the amount and method it was quoted for', () => {
    const state = { quote, key: quoteKeyOf('1180', 'card') };
    expect(quoteLineFor(state, '1180', 'card')).toEqual({ convenienceFeeMinor: 2_360, orderAmountMinor: 120_360 });
    expect(quoteLineFor(state, '1181', 'card')).toBeNull();
    expect(quoteLineFor(state, '1180', 'upi')).toBeNull();
    expect(quoteLineFor(state, '1180', '')).toBeNull();
    expect(quoteLineFor(null, '1180', 'card')).toBeNull();
    // Blank and the open amount are the same request.
    expect(quoteKeyOf(' ', 'card')).toBe(quoteKeyOf('', 'card'));
  });
});

describe('C1 the checkout restriction', () => {
  it('C1: the checkout path carries the restricted method; the fragment reads it back, and an unknown one is dropped', () => {
    const path = razorpayCheckoutPath(PAYMENT, { keyId: 'rzp_test_SYNTH0001', orderId: 'order_SYNTH0000001' }, 'card');
    expect(path).toBe(
      `/app/my-billing/payments/${PAYMENT}/checkout#key_id=rzp_test_SYNTH0001&order_id=order_SYNTH0000001&method=card`,
    );
    expect(parseRazorpayFragment(path.slice(path.indexOf('#')))).toEqual({
      keyId: 'rzp_test_SYNTH0001',
      orderId: 'order_SYNTH0000001',
      method: 'card',
    });
    expect(parseRazorpayFragment('#key_id=rzp_test_SYNTH0001&order_id=order_SYNTH0000001&method=emi')).toEqual({
      keyId: 'rzp_test_SYNTH0001',
      orderId: 'order_SYNTH0000001',
    });
  });

  it('C1: Razorpay opens with only the restricted method shown (a method, never an amount); without one the options are as before', async () => {
    expect(razorpayMethodConfig('upi')).toEqual({
      display: {
        blocks: { restricted: { name: 'Pay by upi', instruments: [{ method: 'upi' }] } },
        sequence: ['block.restricted'],
        preferences: { show_default_blocks: false },
      },
    });
    const seen: RazorpayOptions[] = [];
    class FakeRazorpay {
      constructor(private readonly options: RazorpayOptions) {
        seen.push(options);
      }
      on() {}
      open() {
        this.options.modal.ondismiss();
      }
    }
    const Ctor = FakeRazorpay as unknown as RazorpayConstructor;
    await openRazorpay(Ctor, { keyId: 'rzp_test_SYNTH0001', orderId: 'order_SYNTH0000001', method: 'card' });
    await openRazorpay(Ctor, { keyId: 'rzp_test_SYNTH0001', orderId: 'order_SYNTH0000001' });
    expect(Object.keys(seen[0]!).sort()).toEqual(['config', 'handler', 'key', 'modal', 'order_id']);
    expect(JSON.stringify(seen[0]!.config)).not.toMatch(/amount/);
    expect(Object.keys(seen[1]!).sort()).toEqual(['handler', 'key', 'modal', 'order_id']);
  });
});
