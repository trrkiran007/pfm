import { describe, expect, it } from 'vitest';
import {
  bookingCheckoutTarget,
  bookingReturnPath,
  canDecideDeposit,
  checkoutTimeoutSeconds,
  consumerPayChoices,
  defaulterDaysOf,
  defaulterNotice,
  depositReleaseBody,
  depositReleaseControls,
  formatCountdown,
  formatSignedMinor,
  holdSecondsLeft,
  memberDepositView,
  paymentReturnState,
  staffBookingExtras,
} from './paid';

const BOOKING = '0196f4e0-7777-7fff-8aaa-000000000031';
const PAYMENT = '0196f4e0-7777-7fff-8aaa-000000000032';
const T0 = Date.parse('2026-12-04T10:00:00.000Z');

describe('BKG-02 / OQ-213 the consumer pays a paid quote online or from credit (server answers only)', () => {
  it('OQ-213: a paid quote offers online payment; account credit only when the server says the usable credit covers the total', () => {
    expect(consumerPayChoices({ requiresPayment: true, credit: null })).toEqual(['online']);
    expect(consumerPayChoices({ requiresPayment: true, credit: { coversTotal: false } })).toEqual(['online']);
    expect(consumerPayChoices({ requiresPayment: true, credit: { coversTotal: true } })).toEqual([
      'online',
      'account_credit',
    ]);
  });

  it('BKG-02: a free quote offers no payment choice (no option is sent)', () => {
    expect(consumerPayChoices({ requiresPayment: false, credit: { coversTotal: true } })).toEqual([]);
  });

  it('BR-MNY-02: a signed round-off is shown with its sign from integer paise (never floating point)', () => {
    expect(formatSignedMinor('-49', 'INR')).toBe('−₹0.49');
    expect(formatSignedMinor('50', 'INR')).toBe('₹0.50');
    expect(formatSignedMinor('0', 'INR')).toBe('₹0.00');
    expect(() => formatSignedMinor('1.5', 'INR')).toThrow();
  });
});

describe('BR-BKG-06 the defaulter block shows days only', () => {
  it('BR-BKG-06: the quote says blocked with the days overdue, or that the standing could not be read (never debt)', () => {
    expect(defaulterNotice({ defaulter: { blocked: true, daysOverdue: 61, reason: 'overdue' } })).toEqual({
      kind: 'overdue',
      days: 61,
    });
    expect(defaulterNotice({ defaulter: { blocked: true, daysOverdue: null, reason: 'unavailable' } })).toEqual({
      kind: 'unavailable',
    });
    expect(defaulterNotice({ defaulter: { blocked: false, daysOverdue: 3 } })).toBeNull();
    expect(defaulterNotice({ defaulter: null })).toBeNull();
    expect(defaulterNotice({})).toBeNull();
  });

  it('BR-BKG-06: the 422 refusal yields its days and nothing else; any other answer none', () => {
    const refusal = {
      error: {
        code: 'BOOKING_DEFAULTER_BLOCKED',
        details: [{ field: 'reason', code: 'account_overdue', daysOverdue: 61 }],
      },
    };
    expect(defaulterDaysOf(refusal)).toBe(61);
    expect(defaulterDaysOf({ error: { code: 'BOOKING_DEFAULTER_BLOCKED', details: [] } })).toBeNull();
    expect(defaulterDaysOf({ error: { code: 'BOOKING_SLOT_TAKEN', details: [{ daysOverdue: 3 }] } })).toBeNull();
    expect(defaulterDaysOf(null)).toBeNull();
  });
});

describe('BKG-04 / OQ-218 the hold countdown and the checkout timeout come from the server', () => {
  it('BKG-04: seconds left until the server hold expiry, floored at 0; none without a hold', () => {
    expect(holdSecondsLeft('2026-12-04T10:10:00.000Z', T0)).toBe(600);
    expect(holdSecondsLeft('2026-12-04T10:10:00.000Z', T0 + 599_400)).toBe(1);
    expect(holdSecondsLeft('2026-12-04T10:10:00.000Z', T0 + 600_000)).toBe(0);
    expect(holdSecondsLeft('2026-12-04T10:10:00.000Z', T0 + 900_000)).toBe(0);
    expect(holdSecondsLeft(null, T0)).toBe(0);
    expect(formatCountdown(600)).toBe('10:00');
    expect(formatCountdown(61)).toBe('1:01');
    expect(formatCountdown(0)).toBe('0:00');
  });

  it("OQ-218: the checkout timeout is the server's remaining hold less the time elapsed since its answer", () => {
    const order = { checkoutTimeoutSeconds: 540, holdExpiresAt: '2026-12-04T10:10:00.000Z' };
    expect(checkoutTimeoutSeconds(order, 0)).toBe(540);
    expect(checkoutTimeoutSeconds(order, 240_000)).toBe(300);
    expect(checkoutTimeoutSeconds({ ...order, checkoutTimeoutSeconds: 0 }, 0)).toBe(0);
    expect(checkoutTimeoutSeconds(order, 700_000)).toBe(0);
  });

  it('ADR-0008: the checkout returns to the booking page addressed by ids only', () => {
    expect(bookingReturnPath(BOOKING, PAYMENT)).toBe(`/app/my-bookings/${BOOKING}/payments/${PAYMENT}/return`);
    expect(() => bookingReturnPath('RCT/1', PAYMENT)).toThrow();
    expect(() => bookingReturnPath(BOOKING, 'x')).toThrow();
  });

  it('OQ-218 / PAY-01: the fake checkout returns to the booking return page; nothing opens once the hold is gone', () => {
    const order = {
      bookingId: BOOKING,
      paymentId: PAYMENT,
      checkout: { provider: 'razorpay', keyId: 'rzp_test_SYNTH01', orderId: 'order_SYNTH0000001' },
      holdExpiresAt: '2026-12-04T10:10:00.000Z',
      checkoutTimeoutSeconds: 600,
    };
    const fake = bookingCheckoutTarget({
      mode: 'fake',
      fakeCheckoutBase: 'http://127.0.0.1:4000/dev/fake-checkout',
      webOrigin: 'http://127.0.0.1:3001',
      order,
      elapsedMs: 0,
    });
    expect(fake.kind).toBe('go');
    const url = new URL((fake as { url: string }).url);
    expect(url.pathname).toBe('/dev/fake-checkout/order_SYNTH0000001');
    expect(url.searchParams.get('return')).toBe(
      `http://127.0.0.1:3001/app/my-bookings/${BOOKING}/payments/${PAYMENT}/return`,
    );
    const razorpay = bookingCheckoutTarget({ mode: 'razorpay', webOrigin: 'x', order, elapsedMs: 60_000 });
    expect(razorpay).toEqual({
      kind: 'go',
      url: `/app/my-billing/payments/${PAYMENT}/checkout#key_id=rzp_test_SYNTH01&order_id=order_SYNTH0000001&timeout=540&booking_id=${BOOKING}`,
    });
    expect(bookingCheckoutTarget({ mode: 'fake', webOrigin: 'x', order, elapsedMs: 600_000 })).toEqual({
      kind: 'expired',
    });
    expect(bookingCheckoutTarget({ mode: null, webOrigin: 'x', order, elapsedMs: 0 })).toEqual({ kind: 'unavailable' });
  });
});

describe('PAY-03 / BR-BKG-03 the booking return page shows what the server answered', () => {
  it('PAY-03: a payment not yet successful is shown as the payment outcome only', () => {
    expect(paymentReturnState('initiated', 'held')).toBe('payment');
    expect(paymentReturnState('failed', 'held')).toBe('payment');
  });

  it('BKG-04: a successful payment shows the booking as the server holds it', () => {
    expect(paymentReturnState('success', 'confirmed')).toBe('confirmed');
    expect(paymentReturnState('success', 'pending_approval')).toBe('pending_approval');
    expect(paymentReturnState('success', 'held')).toBe('deciding');
  });

  it('BR-BKG-03: a successful payment on a lapsed hold may still confirm (deciding); a closed booking keeps the money as credit', () => {
    expect(paymentReturnState('success', 'expired')).toBe('lapsed');
    expect(paymentReturnState('success', 'cancelled')).toBe('credit');
    expect(paymentReturnState('success', 'rejected')).toBe('credit');
  });
});

describe('BKG-12 / OQ-299 deposit release', () => {
  it("OQ-297: the member's deposit view never carries the reason", () => {
    const view = memberDepositView({
      state: 'partially_released',
      held: '500000',
      released: '300000',
      deducted: '200000',
      decidedBy: 'staff',
      decidedAt: '2026-12-10T10:00:00.000Z',
      reason: 'Broken chair',
    });
    expect(view).toEqual({ state: 'partially_released', held: '500000', released: '300000', deducted: '200000' });
    expect(JSON.stringify(view)).not.toContain('chair');
    expect(memberDepositView(null)).toBeNull();
    expect(memberDepositView(undefined)).toBeNull();
  });

  it('OQ-299: front desk releases in full only; the property manager and tenant admin may also deduct or forfeit', () => {
    expect(depositReleaseControls(['FRONT_DESK'])).toEqual({ release: true, deduct: false });
    expect(depositReleaseControls(['PROPERTY_MANAGER'])).toEqual({ release: true, deduct: true });
    expect(depositReleaseControls(['TENANT_ADMIN'])).toEqual({ release: true, deduct: true });
    expect(depositReleaseControls(['ACCOUNTANT', 'AUDITOR'])).toEqual({ release: false, deduct: false });
  });

  it('BKG-12: a full release sends the held paise; a part release needs a reason; a forfeit releases 0 with a reason', () => {
    expect(depositReleaseBody({ kind: 'full', amount: '', reason: '' }, '500000', 4)).toEqual({
      ok: true,
      body: { version: 4, released: '500000' },
    });
    expect(depositReleaseBody({ kind: 'part', amount: '3000', reason: ' Broken chair ' }, '500000', 4)).toEqual({
      ok: true,
      body: { version: 4, released: '300000', reason: 'Broken chair' },
    });
    expect(depositReleaseBody({ kind: 'part', amount: '3000', reason: '  ' }, '500000', 4)).toEqual({
      ok: false,
      errors: ['depositRelease.reasonRequired'],
    });
    expect(depositReleaseBody({ kind: 'part', amount: '12.345', reason: 'x' }, '500000', 4)).toEqual({
      ok: false,
      errors: ['depositRelease.invalidAmount'],
    });
    expect(depositReleaseBody({ kind: 'forfeit', amount: '', reason: 'Damage' }, '500000', 4)).toEqual({
      ok: true,
      body: { version: 4, released: '0', reason: 'Damage' },
    });
  });

  it('BKG-12: staff decide a held deposit only after the booking ended (the server checks it again)', () => {
    const b = { status: 'confirmed', endsAt: '2026-12-04T09:00:00.000Z', depositRelease: { state: 'held' } };
    expect(canDecideDeposit(b, T0)).toBe(true);
    expect(canDecideDeposit({ ...b, endsAt: '2026-12-04T11:00:00.000Z' }, T0)).toBe(false);
    expect(canDecideDeposit({ ...b, depositRelease: { state: 'released' } }, T0)).toBe(false);
    expect(canDecideDeposit({ ...b, status: 'cancelled' }, T0)).toBe(false);
    expect(canDecideDeposit({ ...b, status: 'no_show' }, T0)).toBe(true);
    expect(canDecideDeposit({ ...b, depositRelease: undefined }, T0)).toBe(false);
  });
});

describe('BKG-06 / BR-BKG-06 staff booking extras', () => {
  const quote = { total: '677000', requiresPayment: true, defaulter: null };

  it('BKG-06: offline sends the mode, the quoted total and the received day; add to invoice sends no payment object', () => {
    expect(
      staffBookingExtras(quote, {
        option: 'offline',
        mode: 'upi',
        receivedOn: '2026-12-04',
        reference: ' UTR-SYNTH-1 ',
        bankName: '',
        overrideReason: '',
      }),
    ).toEqual({
      ok: true,
      body: {
        paymentOption: 'offline',
        offline: { mode: 'upi', amount: '677000', receivedOn: '2026-12-04', reference: 'UTR-SYNTH-1' },
      },
    });
    expect(
      staffBookingExtras(quote, {
        option: 'add_to_invoice',
        mode: 'cash',
        receivedOn: '',
        reference: '',
        bankName: '',
        overrideReason: '',
      }),
    ).toEqual({ ok: true, body: { paymentOption: 'add_to_invoice' } });
  });

  it('BKG-06: a paid quote needs an option and offline needs a received day; a free quote sends none', () => {
    const empty = {
      option: '',
      mode: 'cash',
      receivedOn: '',
      reference: '',
      bankName: '',
      overrideReason: '',
    } as const;
    expect(staffBookingExtras(quote, empty)).toEqual({ ok: false, errors: ['staffBook.optionRequired'] });
    expect(staffBookingExtras(quote, { ...empty, option: 'offline' })).toEqual({
      ok: false,
      errors: ['staffBook.receivedOnRequired'],
    });
    expect(staffBookingExtras({ total: '0', requiresPayment: false, defaulter: null }, empty)).toEqual({
      ok: true,
      body: {},
    });
  });

  it('BR-BKG-06 / OQ-219: over the block staff must give a reason (1 to 300 characters), sent only while blocked', () => {
    const blocked = { ...quote, defaulter: { blocked: true, daysOverdue: 70, reason: 'overdue' as const } };
    const form = {
      option: 'add_to_invoice',
      mode: 'cash',
      receivedOn: '',
      reference: '',
      bankName: '',
      overrideReason: '',
    } as const;
    expect(staffBookingExtras(blocked, form)).toEqual({ ok: false, errors: ['staffBook.overrideRequired'] });
    expect(staffBookingExtras(blocked, { ...form, overrideReason: 'x'.repeat(301) })).toEqual({
      ok: false,
      errors: ['staffBook.overrideTooLong'],
    });
    expect(staffBookingExtras(blocked, { ...form, overrideReason: ' Dues settled at the desk ' })).toEqual({
      ok: true,
      body: { paymentOption: 'add_to_invoice', defaulterOverrideReason: 'Dues settled at the desk' },
    });
    expect(staffBookingExtras(quote, { ...form, overrideReason: 'ignored' })).toEqual({
      ok: true,
      body: { paymentOption: 'add_to_invoice' },
    });
  });
});
