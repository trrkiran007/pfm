import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAttempt } from '../idempotency';
import {
  bookingCheckoutTarget,
  bookingOrderBody,
  bookingReturnView,
  canDecideDeposit,
  checkoutTimeoutSeconds,
  createLapseGate,
  createLatest,
  defaulterRefusal,
  depositDecidedBySystem,
  depositReleaseBody,
  expiredNoticeKey,
  heldBookingPath,
  heldView,
  holdAnnouncement,
  parseHeldChoice,
  payMethodChoices,
  paymentReturnState,
  rolesAt,
  serverOffsetMs,
  staffBookingExtras,
  submissionKey,
} from './paid';

/**
 * I6 slice 10 fix (web; arch M1-M3, m1-m7, ct M1-M4, m1, m6, m7, mutation gaps; R37 / OQ-308, R38 / OQ-309, OQ-306, OQ-218):
 * the helpers the fixed screens use. Every amount and decision stays the server's; these only choose what to show and shape
 * what is sent. Synthetic values only.
 */
const BOOKING = '0196f4e0-7777-7fff-8aaa-000000000041';
const PAYMENT = '0196f4e0-7777-7fff-8aaa-000000000042';
const PROPERTY = '0196f4e0-7777-7fff-8aaa-000000000043';
const OTHER = '0196f4e0-7777-7fff-8aaa-000000000044';
const EXPIRES = '2026-12-04T10:10:00.000Z';
const T0 = Date.parse('2026-12-04T10:00:00.000Z');

const order = (over: Record<string, unknown> = {}) => ({
  bookingId: BOOKING,
  paymentId: PAYMENT,
  checkout: { provider: 'razorpay', keyId: 'rzp_test_SYNTH01', orderId: 'order_SYNTH0000001' },
  holdExpiresAt: EXPIRES,
  checkoutTimeoutSeconds: 540,
  ...over,
});

afterEach(() => vi.useRealTimers());

describe('BKG-04 arch M1 / ct M2: the countdown asks the page to re-read once per hold expiry', () => {
  it('BKG-04: across any number of re-renders at 0 seconds left, the lapse fires once for that holdExpiresAt', () => {
    const gate = createLapseGate();
    expect(gate.fire(EXPIRES, 12)).toBe(false);
    const fired = Array.from({ length: 50 }, () => gate.fire(EXPIRES, 0)).filter(Boolean);
    expect(fired).toEqual([true]);
  });

  it('BKG-04: a new hold expiry (another hold) may fire again, once', () => {
    const gate = createLapseGate();
    expect(gate.fire(EXPIRES, 0)).toBe(true);
    expect(gate.fire('2026-12-04T10:20:00.000Z', 0)).toBe(true);
    expect(gate.fire('2026-12-04T10:20:00.000Z', 0)).toBe(false);
    expect(gate.fire(EXPIRES, 0)).toBe(false);
  });
});

describe('BKG-04 arch m7: the countdown is announced politely at its start and at its lapse only', () => {
  it('BKG-04: while time is left the region names the time at the start (not each second); at 0 it names the lapse', () => {
    expect(holdAnnouncement(600, 600)).toEqual({ key: 'paid.holdStarted', vars: { time: '10:00' } });
    expect(holdAnnouncement(600, 42)).toEqual({ key: 'paid.holdStarted', vars: { time: '10:00' } });
    expect(holdAnnouncement(600, 0)).toEqual({ key: 'paid.holdLapsedAnnounce' });
  });
});

describe('OQ-218 arch m1 / ct M3: the device clock never vetoes checkout', () => {
  it("OQ-218: the timeout is the server's checkoutTimeoutSeconds less the time elapsed since its answer", () => {
    expect(checkoutTimeoutSeconds({ checkoutTimeoutSeconds: 540 }, 0)).toBe(540);
    expect(checkoutTimeoutSeconds({ checkoutTimeoutSeconds: 540 }, 30_500)).toBe(509);
    expect(checkoutTimeoutSeconds({ checkoutTimeoutSeconds: 540 }, 539_000)).toBe(1);
    expect(checkoutTimeoutSeconds({ checkoutTimeoutSeconds: 540 }, 540_000)).toBe(0);
    expect(checkoutTimeoutSeconds({ checkoutTimeoutSeconds: 540 }, -5_000)).toBe(540);
    expect(checkoutTimeoutSeconds({ checkoutTimeoutSeconds: 0 }, 0)).toBe(0);
  });

  it('OQ-218: a device clock two hours past the hold expiry still opens checkout with the server timeout 540', () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(EXPIRES) + 2 * 3_600_000);
    const target = bookingCheckoutTarget({ mode: 'razorpay', webOrigin: 'x', order: order(), elapsedMs: 0 });
    expect(target.kind).toBe('go');
    expect((target as { url: string }).url).toContain('timeout=540');
    vi.setSystemTime(Date.parse(EXPIRES) - 2 * 3_600_000);
    expect(bookingCheckoutTarget({ mode: 'razorpay', webOrigin: 'x', order: order(), elapsedMs: 540_000 })).toEqual({
      kind: 'expired',
    });
  });

  it("OQ-218: the server's clock offset from its own time (the health answer), taken at the round trip's midpoint", () => {
    expect(serverOffsetMs('2026-12-04T10:00:00.000Z', T0 - 3_600_000 - 200, T0 - 3_600_000 + 200)).toBe(3_600_000);
    expect(serverOffsetMs('2026-12-04T10:00:00.000Z', T0 + 5_000, T0 + 5_000)).toBe(-5_000);
    expect(serverOffsetMs('not a time', T0, T0)).toBe(0);
  });
});

describe('PAY-01 arch M2 / ct M4 (ADR-0008): the Razorpay branch of a booking order returns to the booking', () => {
  it('ADR-0008: the Razorpay checkout page carries the booking id (and the server restriction) in its fragment', () => {
    const target = bookingCheckoutTarget({
      mode: 'razorpay',
      webOrigin: 'x',
      order: order({ checkoutRestriction: { method: 'upi' } }),
      elapsedMs: 0,
    });
    expect(target).toEqual({
      kind: 'go',
      url: `/app/my-billing/payments/${PAYMENT}/checkout#key_id=rzp_test_SYNTH01&order_id=order_SYNTH0000001&method=upi&timeout=540&booking_id=${BOOKING}`,
    });
  });

  it('PAY-01 (mutant 17): the fake mode without its base URL opens nothing (unavailable)', () => {
    expect(
      bookingCheckoutTarget({
        mode: 'fake',
        fakeCheckoutBase: undefined,
        webOrigin: 'x',
        order: order(),
        elapsedMs: 0,
      }),
    ).toEqual({ kind: 'unavailable' });
  });
});

describe('PAY-09 / OQ-306 arch M3 / ct M1: the payer picks a method while the quote requires one', () => {
  const fees = {
    methodRequired: true,
    methods: [
      { method: 'upi', bearer: 'payer', convenienceFee: '2360', amountPayable: '679360' },
      { method: 'card', bearer: 'property', convenienceFee: '0', amountPayable: '677000' },
    ],
  } as const;
  const quote = { requiresPayment: true, convenienceFees: fees };

  it('OQ-306: the methods offered are the quote fees; none while no method is required', () => {
    expect(payMethodChoices(quote).map((m) => m.method)).toEqual(['upi', 'card']);
    expect(payMethodChoices({ requiresPayment: true, convenienceFees: { ...fees, methodRequired: false } })).toEqual(
      [],
    );
    expect(payMethodChoices({ requiresPayment: true })).toEqual([]);
    expect(payMethodChoices({ requiresPayment: false, convenienceFees: fees })).toEqual([]);
  });

  it("OQ-306: the payment order names the method and exactly the quote's fee for it; none when no method is required", () => {
    expect(bookingOrderBody(quote, 'upi')).toEqual({ ok: true, body: { method: 'upi', convenienceFee: '2360' } });
    expect(bookingOrderBody(quote, 'card')).toEqual({ ok: true, body: { method: 'card', convenienceFee: '0' } });
    expect(bookingOrderBody(quote, null)).toEqual({ ok: false, errors: ['paid.methodRequired'] });
    expect(bookingOrderBody(quote, 'wallet')).toEqual({ ok: false, errors: ['paid.methodRequired'] });
    expect(bookingOrderBody({ requiresPayment: true }, null)).toEqual({ ok: true, body: {} });
    expect(
      bookingOrderBody({ requiresPayment: true, convenienceFees: { ...fees, methodRequired: false } }, 'upi'),
    ).toEqual({
      ok: true,
      body: {},
    });
  });

  it('OQ-306: the choice travels to the held page by id and query (no new server field); anything malformed is dropped', () => {
    const path = heldBookingPath(BOOKING, { method: 'upi', convenienceFee: '2360' });
    expect(path).toBe(`/app/my-bookings/${BOOKING}?method=upi&fee=2360`);
    expect(parseHeldChoice(path.slice(path.indexOf('?')))).toEqual({ method: 'upi', convenienceFee: '2360' });
    expect(heldBookingPath(BOOKING, {})).toBe(`/app/my-bookings/${BOOKING}`);
    expect(parseHeldChoice('')).toEqual({});
    expect(parseHeldChoice('?method=cash&fee=2360')).toEqual({});
    expect(parseHeldChoice('?method=upi&fee=-1')).toEqual({});
    expect(parseHeldChoice('?method=upi&fee=12.5')).toEqual({});
    expect(parseHeldChoice('?method=upi')).toEqual({});
    expect(() => heldBookingPath('RCT/1', {})).toThrow();
  });
});

describe('R37 / OQ-308 / BR-BKG-03 ct m1, m7: the return page and the booking page say what the server decided', () => {
  it('R37: an unplaced payment is definite credit, whatever the booking status', () => {
    expect(paymentReturnState('success', 'expired', 'unplaced')).toBe('credit');
    expect(paymentReturnState('success', 'held', 'unplaced')).toBe('credit');
    expect(paymentReturnState('success', 'expired', 'pending')).toBe('lapsed');
    expect(paymentReturnState('success', 'expired', null)).toBe('lapsed');
    expect(paymentReturnState('initiated', 'expired', 'unplaced')).toBe('payment');
  });

  it('BKG-04 (mutant 21): a completed or checked-in booking shows as confirmed', () => {
    expect(paymentReturnState('success', 'completed')).toBe('confirmed');
    expect(paymentReturnState('success', 'checked_in')).toBe('confirmed');
  });

  it('BKG-04 ct m7: a held booking whose expiry passed on the server clock is shown lapsed even before the sweep', () => {
    const b = { status: 'held', holdExpiresAt: EXPIRES };
    expect(heldView(b, T0)).toBe('pay');
    expect(heldView(b, Date.parse(EXPIRES))).toBe('lapsed');
    expect(heldView(b, Date.parse(EXPIRES) + 1)).toBe('lapsed');
    expect(heldView({ status: 'held', holdExpiresAt: null }, T0)).toBeNull();
    expect(heldView({ status: 'confirmed', holdExpiresAt: EXPIRES }, T0)).toBeNull();
  });

  it('BR-BKG-03 / R37: an expired paid booking whose money was unplaced says so definitely; otherwise the lapsed help', () => {
    const b = { status: 'expired', paymentOption: 'online' };
    expect(expiredNoticeKey({ ...b, paymentDecision: 'unplaced' })).toBe('paid.expiredCredit');
    expect(expiredNoticeKey({ ...b, paymentDecision: 'pending' })).toBe('paid.expiredHelp');
    expect(expiredNoticeKey(b)).toBe('paid.expiredHelp');
    expect(expiredNoticeKey({ status: 'expired', paymentOption: null })).toBeNull();
    expect(expiredNoticeKey({ status: 'held', paymentOption: 'online' })).toBeNull();
  });

  it('PAY-03 arch m6: the return page shows an error state (with reload) when the booking cannot be read', () => {
    const paid = { state: 'success' };
    expect(bookingReturnView(null, null, null)).toEqual({ kind: 'none' });
    expect(bookingReturnView(paid, null, { error: { code: 'NETWORK' } })).toEqual({ kind: 'error' });
    expect(bookingReturnView(paid, null, null)).toEqual({ kind: 'loading' });
    expect(bookingReturnView(paid, { status: 'confirmed' }, null)).toEqual({ kind: 'state', state: 'confirmed' });
    expect(bookingReturnView({ state: 'failed' }, { status: 'held' }, null)).toEqual({ kind: 'none' });
    expect(bookingReturnView(paid, { status: 'expired', paymentDecision: 'unplaced' }, null)).toEqual({
      kind: 'state',
      state: 'credit',
    });
  });
});

describe('BR-BKG-06 arch m2 (OQ-292): a refusal whose standing could not be read is never shown as debt', () => {
  it('BR-BKG-06: the create refusal with standing_unavailable is the "could not check" notice; account_overdue gives its days', () => {
    expect(
      defaulterRefusal({
        error: { code: 'BOOKING_DEFAULTER_BLOCKED', details: [{ field: 'reason', code: 'standing_unavailable' }] },
      }),
    ).toEqual({ kind: 'unavailable' });
    expect(
      defaulterRefusal({
        error: {
          code: 'BOOKING_DEFAULTER_BLOCKED',
          details: [{ field: 'reason', code: 'account_overdue', daysOverdue: 61 }],
        },
      }),
    ).toEqual({ kind: 'overdue', days: 61 });
    expect(defaulterRefusal({ error: { code: 'BOOKING_DEFAULTER_BLOCKED', details: [] } })).toEqual({
      kind: 'unavailable',
    });
    expect(defaulterRefusal({ error: { code: 'BOOKING_SLOT_TAKEN', details: [] } })).toBeNull();
  });
});

describe('ADR-0007 arch m3: changing the pay option is a new submission (never the same key with another body)', () => {
  it('ADR-0007: a retry of the same body keeps its key; a changed option gets a new one', () => {
    let n = 0;
    const attempt = createAttempt(() => `key-${++n}`.padEnd(16, '0'));
    const online = { amenityId: 'a', paymentOption: 'online' };
    const first = submissionKey(attempt, online);
    attempt.settle('retryable');
    expect(submissionKey(attempt, online)).toBe(first);
    expect(submissionKey(attempt, { ...online, paymentOption: 'account_credit' })).not.toBe(first);
  });
});

describe('OQ-299 arch m4: deposit roles come from the active property only', () => {
  it("OQ-299: a manager grant on another property does not give this property's deduct control", () => {
    const grants = [
      { role: 'FRONT_DESK', propertyId: PROPERTY },
      { role: 'PROPERTY_MANAGER', propertyId: OTHER },
    ];
    expect(rolesAt(grants, PROPERTY)).toEqual(['FRONT_DESK']);
    expect(rolesAt([{ role: 'TENANT_ADMIN', propertyId: null }], PROPERTY)).toEqual(['TENANT_ADMIN']);
    expect(rolesAt(grants, null)).toEqual([]);
  });
});

describe('OQ-56 arch m5: a stale preview never stands for the fresh one', () => {
  it('OQ-56: only the latest preview request may set the preview; clearing ends every earlier one', () => {
    const latest = createLatest();
    const first = latest.next();
    const second = latest.next();
    expect(latest.isLatest(first)).toBe(false);
    expect(latest.isLatest(second)).toBe(true);
    latest.clear();
    expect(latest.isLatest(second)).toBe(false);
  });
});

describe('R38 / OQ-309 BKG-12: the deposit card says the system releases it, up front', () => {
  it('R38: mode automatic (or the FEATURE_DISABLED fallback) means the automatic notice, not the form', () => {
    expect(depositDecidedBySystem({ mode: 'automatic' }, false)).toBe(true);
    expect(depositDecidedBySystem({ mode: 'manual' }, false)).toBe(false);
    expect(depositDecidedBySystem({}, false)).toBe(false);
    expect(depositDecidedBySystem({ mode: 'manual' }, true)).toBe(true);
    expect(depositDecidedBySystem(null, false)).toBe(false);
  });
});

describe('ct mutation gaps (BKG-06, BKG-12, BR-BKG-06)', () => {
  const form = {
    option: 'add_to_invoice',
    mode: 'cash',
    receivedOn: '',
    reference: '',
    bankName: '',
    overrideReason: '',
  } as const;

  it('BR-BKG-06 (mutant 36): a quote showing the account not blocked asks no override reason', () => {
    const notBlocked = { total: '677000', requiresPayment: true, defaulter: { blocked: false, daysOverdue: 2 } };
    expect(staffBookingExtras(notBlocked, form)).toEqual({ ok: true, body: { paymentOption: 'add_to_invoice' } });
  });

  it('BKG-06 (mutant 33): the bank name is sent trimmed', () => {
    const r = staffBookingExtras(
      { total: '677000', requiresPayment: true, defaulter: null },
      { ...form, option: 'offline', mode: 'bank_transfer', receivedOn: '2026-12-04', bankName: '  Synthetic Bank  ' },
    );
    expect(r).toEqual({
      ok: true,
      body: {
        paymentOption: 'offline',
        offline: { mode: 'bank_transfer', amount: '677000', receivedOn: '2026-12-04', bankName: 'Synthetic Bank' },
      },
    });
  });

  it('BKG-12 (mutants 26, 27): a deduction reason of 300 characters is kept; 301 is refused', () => {
    expect(depositReleaseBody({ kind: 'forfeit', amount: '', reason: 'r'.repeat(300) }, '500000', 2)).toEqual({
      ok: true,
      body: { version: 2, released: '0', reason: 'r'.repeat(300) },
    });
    expect(depositReleaseBody({ kind: 'forfeit', amount: '', reason: 'r'.repeat(301) }, '500000', 2)).toEqual({
      ok: false,
      errors: ['depositRelease.reasonTooLong'],
    });
  });

  it('BKG-12 (mutants 30, 31): a deposit is decidable from the end instant, for checked-in and completed bookings too', () => {
    const b = { status: 'confirmed', endsAt: '2026-12-04T10:00:00.000Z', depositRelease: { state: 'held' } };
    expect(canDecideDeposit(b, T0)).toBe(true);
    expect(canDecideDeposit(b, T0 - 1)).toBe(false);
    expect(canDecideDeposit({ ...b, status: 'checked_in' }, T0)).toBe(true);
    expect(canDecideDeposit({ ...b, status: 'completed' }, T0)).toBe(true);
    expect(canDecideDeposit({ ...b, status: 'held' }, T0)).toBe(false);
  });
});
