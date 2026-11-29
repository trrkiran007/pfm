import { describe, expect, it } from 'vitest';
import type { LocalDate } from '@propsquare/shared-kernel';
import {
  bounceChargePlan,
  bounceReversal,
  CHEQUE_STATUS_TARGETS,
  chequeStatusTransition,
  chequeStepEffects,
  checkChequeStatusDate,
  isChequeNumber,
  paymentDecisionTransition,
  paymentMoneyInEffect,
  provisionalClearing,
  receiptWatermark,
  type PaymentAllocationFact,
} from './cheque';

/**
 * I5 slice 3 (PAY-05, BR-PAY-05, RCT-06, E2E-04, OQ-05, OQ-06, OQ-07, OQ-103, OQ-112; ADR-0011 ruling 3 and Addendum A): the
 * cheque path decided purely. What each cheque step does by the "credit on receipt" setting, the exact reversal of a bounce,
 * the clearing of provisional allocations, the status dates, the bounce charge and the receipt watermark. Bigint paise,
 * synthetic ids only.
 */
const day = (d: string) => d as LocalDate;
const cheque = (state: string) => ({ channel: 'offline' as const, mode: 'cheque' as const, state: state as never });

describe('ADR-0011 / OQ-112 the decision on a pending cheque goes through the cheque machine', () => {
  it('BR-PAY-05: confirming a pending cheque moves it to received (never success)', () => {
    expect(paymentDecisionTransition(cheque('pending_confirmation'), 'confirm')).toEqual({
      ok: true,
      value: 'received',
    });
  });

  it('OQ-112: rejecting a pending cheque moves it to rejected', () => {
    expect(paymentDecisionTransition(cheque('pending_confirmation'), 'reject')).toEqual({
      ok: true,
      value: 'rejected',
    });
  });

  it('ADR-0011: a cheque that is not pending cannot be confirmed or rejected (INVALID_STATE)', () => {
    for (const state of ['received', 'deposited', 'cleared', 'bounced', 'rejected', 'reversed'])
      for (const decision of ['confirm', 'reject'] as const) {
        const r = paymentDecisionTransition(cheque(state), decision);
        expect(r.ok, `${state} ${decision}`).toBe(false);
        if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
      }
  });

  it('ADR-0011: a state that is not a cheque state is INVALID_STATE (success, constructor)', () => {
    for (const state of ['success', 'initiated', 'constructor']) {
      const r = paymentDecisionTransition(cheque(state), 'confirm');
      expect(r.ok, state).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
    }
  });

  it('m9: an offline non-cheque payment keeps the slice 2 dispatch (success or rejected); online stays refused', () => {
    const cash = { channel: 'offline' as const, mode: 'cash' as const, state: 'pending_confirmation' as const };
    expect(paymentDecisionTransition(cash, 'confirm')).toEqual({ ok: true, value: 'success' });
    expect(paymentDecisionTransition(cash, 'reject')).toEqual({ ok: true, value: 'rejected' });
    const online = paymentDecisionTransition({ channel: 'online', mode: 'online', state: 'initiated' }, 'confirm');
    expect(online.ok).toBe(false);
    if (!online.ok) expect(online.error.code).toBe('INVALID_STATE');
  });
});

describe('PAY-05 / ADR-0011 the cheque status route moves only along the cheque machine', () => {
  it('PAY-05: the targets of the route are deposited, cleared and bounced', () => {
    expect([...CHEQUE_STATUS_TARGETS]).toEqual(['deposited', 'cleared', 'bounced']);
  });

  const legal: [string, string][] = [
    ['received', 'deposited'],
    ['deposited', 'cleared'],
    ['deposited', 'bounced'],
  ];
  it.each(legal)('PAY-05: cheque %s -> %s is legal', (from, to) => {
    expect(chequeStatusTransition(cheque(from), to as never)).toEqual({ ok: true, value: to });
  });

  const states = ['pending_confirmation', 'received', 'deposited', 'cleared', 'bounced', 'rejected', 'reversed'];
  const illegal = states.flatMap((from) =>
    CHEQUE_STATUS_TARGETS.filter((to) => !legal.some(([f, t]) => f === from && t === to)).map((to) => [from, to]),
  );
  it.each(illegal)('PAY-05: cheque %s -> %s is INVALID_STATE', (from, to) => {
    const r = chequeStatusTransition(cheque(from), to as never);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
  });

  it('PAY-05: a target outside deposited, cleared and bounced is VALIDATION_FAILED (received, reversed, rejected)', () => {
    for (const to of ['received', 'reversed', 'rejected', 'constructor']) {
      const r = chequeStatusTransition(cheque('deposited'), to as never);
      expect(r.ok, to).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
    }
  });

  it('PAY-05: only a cheque has a cheque status (cash, upi and online are INVALID_STATE)', () => {
    for (const p of [
      { channel: 'offline' as const, mode: 'cash' as const, state: 'success' as const },
      { channel: 'offline' as const, mode: 'upi' as const, state: 'success' as const },
      { channel: 'online' as const, mode: 'online' as const, state: 'success' as const },
    ]) {
      const r = chequeStatusTransition(p, 'deposited');
      expect(r.ok, p.mode).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
    }
  });
});

describe('BR-PAY-05 / OQ-05 cheque effects by step and the credit-on-receipt setting', () => {
  it('OQ-05: received with credit on receipt off records provisional allocations; nothing financial; a provisional receipt', () => {
    expect(chequeStepEffects('received', false)).toEqual({
      allocations: 'record_provisional',
      money: 'none',
      receipt: 'provisional',
      paymentSucceeded: false,
    });
  });

  it('OQ-05: received with credit on receipt on takes effect at once; the receipt is still provisional', () => {
    expect(chequeStepEffects('received', true)).toEqual({
      allocations: 'record_effective',
      money: 'takes_effect',
      receipt: 'provisional',
      paymentSucceeded: true,
    });
  });

  it('ADR-0011 ruling 3: deposited has no financial effect, either way', () => {
    for (const credit of [false, true])
      expect(chequeStepEffects('deposited', credit)).toEqual({
        allocations: 'none',
        money: 'none',
        receipt: null,
        paymentSucceeded: false,
      });
  });

  it('OQ-05: cleared with credit on receipt off clears the provisional allocations and the money takes effect', () => {
    expect(chequeStepEffects('cleared', false)).toEqual({
      allocations: 'clear_provisional',
      money: 'takes_effect',
      receipt: 'issued',
      paymentSucceeded: true,
    });
  });

  it('OQ-05: cleared with credit on receipt on changes nothing financial; the receipt is issued', () => {
    expect(chequeStepEffects('cleared', true)).toEqual({
      allocations: 'none',
      money: 'none',
      receipt: 'issued',
      paymentSucceeded: false,
    });
  });

  it('PAY-05 / RCT-06: bounced with credit on receipt on reverses the allocations and the money; the receipt is cancelled', () => {
    expect(chequeStepEffects('bounced', true)).toEqual({
      allocations: 'reverse_effective',
      money: 'reversed',
      receipt: 'cancelled',
      paymentSucceeded: false,
    });
  });

  it('PAY-05 / RCT-06: bounced with credit on receipt off reverses the provisional allocations only; the receipt is cancelled', () => {
    expect(chequeStepEffects('bounced', false)).toEqual({
      allocations: 'reverse_provisional',
      money: 'none',
      receipt: 'cancelled',
      paymentSucceeded: false,
    });
  });
});

describe('BR-MNY-04 / R-01 whether a payment’s money is in effect', () => {
  it('R-01: a posted non-cheque payment is in effect; a waiting or rejected one is not', () => {
    expect(paymentMoneyInEffect({ mode: 'cash', state: 'success', posted: true, creditOnReceipt: null })).toBe(true);
    expect(
      paymentMoneyInEffect({ mode: 'upi', state: 'pending_confirmation', posted: false, creditOnReceipt: null }),
    ).toBe(false);
    expect(paymentMoneyInEffect({ mode: 'cash', state: 'rejected', posted: false, creditOnReceipt: null })).toBe(false);
  });

  it('OQ-05: a received or deposited cheque is in effect only with credit on receipt; cleared always; bounced never', () => {
    const at = (state: string, credit: boolean | null) =>
      paymentMoneyInEffect({
        mode: 'cheque',
        state: state as never,
        posted: state !== 'pending_confirmation',
        creditOnReceipt: credit,
      });
    expect([at('received', false), at('deposited', false), at('received', true), at('deposited', true)]).toEqual([
      false,
      false,
      true,
      true,
    ]);
    expect([at('cleared', false), at('cleared', true), at('bounced', false), at('bounced', true)]).toEqual([
      true,
      true,
      false,
      false,
    ]);
    expect(at('pending_confirmation', null)).toBe(false);
  });
});

const alloc = (over: Partial<PaymentAllocationFact> & { id: string; invoiceId: string }): PaymentAllocationFact => ({
  amountMinor: 1_000n,
  provisional: false,
  reversesId: null,
  ...over,
});

describe('PAY-05 / E2E-04 a bounce reverses exactly', () => {
  it('E2E-04: with the money in effect, each live allocation is reversed, the invoices reopen and one ledger row restores dues and removes the advance lot', () => {
    const r = bounceReversal({
      amountMinor: 250_000n,
      moneyInEffect: true,
      allocations: [
        alloc({ id: 'a1', invoiceId: 'i1', amountMinor: 118_000n }),
        alloc({ id: 'a2', invoiceId: 'i2', amountMinor: 100_000n }),
      ],
      invoices: [
        { invoiceId: 'i1', totalMinor: 118_000n, paidMinor: 118_000n, state: 'paid' },
        { invoiceId: 'i2', totalMinor: 118_000n, paidMinor: 100_000n, state: 'partially_paid' },
      ],
      lots: [{ lotId: 'l1', originalMinor: 32_000n, remainingMinor: 32_000n }],
    });
    expect(r.ok && r.value).toEqual({
      reversals: [
        { reversesId: 'a1', invoiceId: 'i1', amountMinor: -118_000n, provisional: false },
        { reversesId: 'a2', invoiceId: 'i2', amountMinor: -100_000n, provisional: false },
      ],
      invoices: [
        { invoiceId: 'i1', amountMinor: 118_000n, paidAfterMinor: 0n, stateAfter: 'posted' },
        { invoiceId: 'i2', amountMinor: 100_000n, paidAfterMinor: 0n, stateAfter: 'posted' },
      ],
      lotReversals: [{ lotId: 'l1', amountMinor: 32_000n }],
      reversedMinor: 218_000n,
      advanceMinor: 32_000n,
      ledger: { balanceDelta: 218_000n, advanceDelta: -32_000n },
    });
  });

  it('ADR-0011: an invoice another payment also settles goes back to partially paid, not posted', () => {
    const r = bounceReversal({
      amountMinor: 50_000n,
      moneyInEffect: true,
      allocations: [alloc({ id: 'a1', invoiceId: 'i1', amountMinor: 50_000n })],
      invoices: [{ invoiceId: 'i1', totalMinor: 118_000n, paidMinor: 118_000n, state: 'paid' }],
      lots: [],
    });
    expect(r.ok && r.value.invoices).toEqual([
      { invoiceId: 'i1', amountMinor: 50_000n, paidAfterMinor: 68_000n, stateAfter: 'partially_paid' },
    ]);
    expect(r.ok && r.value.ledger).toEqual({ balanceDelta: 50_000n, advanceDelta: 0n });
  });

  it('OQ-05: with the money not in effect, only the provisional allocations are reversed; no invoice, ledger or lot changes', () => {
    const r = bounceReversal({
      amountMinor: 150_000n,
      moneyInEffect: false,
      allocations: [
        alloc({ id: 'p1', invoiceId: 'i1', amountMinor: 118_000n, provisional: true }),
        alloc({ id: 'p2', invoiceId: 'i2', amountMinor: 32_000n, provisional: true }),
      ],
      invoices: [],
      lots: [],
    });
    expect(r.ok && r.value).toEqual({
      reversals: [
        { reversesId: 'p1', invoiceId: 'i1', amountMinor: -118_000n, provisional: true },
        { reversesId: 'p2', invoiceId: 'i2', amountMinor: -32_000n, provisional: true },
      ],
      invoices: [],
      lotReversals: [],
      reversedMinor: 150_000n,
      advanceMinor: 0n,
      ledger: null,
    });
  });

  it('BR-MNY-03: an allocation already reversed is not reversed again, and a reversal row is never reversed', () => {
    const r = bounceReversal({
      amountMinor: 30_000n,
      moneyInEffect: false,
      allocations: [
        alloc({ id: 'p1', invoiceId: 'i1', amountMinor: 10_000n, provisional: true }),
        alloc({ id: 'r1', invoiceId: 'i1', amountMinor: -10_000n, provisional: true, reversesId: 'p1' }),
        alloc({ id: 'p2', invoiceId: 'i2', amountMinor: 20_000n, provisional: true }),
      ],
      invoices: [],
      lots: [],
    });
    expect(r.ok && r.value.reversals).toEqual([
      { reversesId: 'p2', invoiceId: 'i2', amountMinor: -20_000n, provisional: true },
    ]);
  });

  it('PAY-05 (proposed OQ): an advance lot from the cheque that a later invoice already used in part refuses the bounce (INVALID_STATE advance_applied)', () => {
    const r = bounceReversal({
      amountMinor: 50_000n,
      moneyInEffect: true,
      allocations: [],
      invoices: [],
      lots: [{ lotId: 'l1', originalMinor: 50_000n, remainingMinor: 20_000n }],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('INVALID_STATE');
      expect(JSON.stringify(r.error.details)).toContain('advance_applied');
    }
  });

  it('BR-MNY-04: reversals plus the lot must add up to the payment, and an invoice to reopen must be read (INVALID_STATE)', () => {
    const short = bounceReversal({
      amountMinor: 60_000n,
      moneyInEffect: true,
      allocations: [alloc({ id: 'a1', invoiceId: 'i1', amountMinor: 50_000n })],
      invoices: [{ invoiceId: 'i1', totalMinor: 50_000n, paidMinor: 50_000n, state: 'paid' }],
      lots: [],
    });
    expect(short.ok).toBe(false);
    if (!short.ok) expect(short.error.code).toBe('INVALID_STATE');
    const missing = bounceReversal({
      amountMinor: 50_000n,
      moneyInEffect: true,
      allocations: [alloc({ id: 'a1', invoiceId: 'i1', amountMinor: 50_000n })],
      invoices: [],
      lots: [],
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('INVALID_STATE');
  });

  it('BR-MNY-04: a reversal that would make an invoice’s paid amount negative, or reopen a cancelled invoice, is INVALID_STATE', () => {
    const negative = bounceReversal({
      amountMinor: 50_000n,
      moneyInEffect: true,
      allocations: [alloc({ id: 'a1', invoiceId: 'i1', amountMinor: 50_000n })],
      invoices: [{ invoiceId: 'i1', totalMinor: 50_000n, paidMinor: 10_000n, state: 'partially_paid' }],
      lots: [],
    });
    expect(negative.ok).toBe(false);
    const cancelled = bounceReversal({
      amountMinor: 50_000n,
      moneyInEffect: true,
      allocations: [alloc({ id: 'a1', invoiceId: 'i1', amountMinor: 50_000n })],
      invoices: [{ invoiceId: 'i1', totalMinor: 50_000n, paidMinor: 50_000n, state: 'cancelled' }],
      lots: [],
    });
    expect(cancelled.ok).toBe(false);
    if (!cancelled.ok) expect(cancelled.error.code).toBe('INVALID_STATE');
  });

  it('OQ-05: a provisional allocation left live while the money is in effect (or the reverse) is INVALID_STATE', () => {
    const r = bounceReversal({
      amountMinor: 10_000n,
      moneyInEffect: true,
      allocations: [alloc({ id: 'p1', invoiceId: 'i1', amountMinor: 10_000n, provisional: true })],
      invoices: [{ invoiceId: 'i1', totalMinor: 10_000n, paidMinor: 0n, state: 'posted' }],
      lots: [],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
    const back = bounceReversal({
      amountMinor: 10_000n,
      moneyInEffect: false,
      allocations: [alloc({ id: 'a1', invoiceId: 'i1', amountMinor: 10_000n })],
      invoices: [],
      lots: [],
    });
    expect(back.ok).toBe(false);
  });
});

describe('OQ-05 clearing the provisional allocations of a cheque', () => {
  it('OQ-05: the live provisional allocations are reversed and requested again as effective amounts, invoice by invoice', () => {
    expect(
      provisionalClearing([
        alloc({ id: 'p1', invoiceId: 'i1', amountMinor: 118_000n, provisional: true }),
        alloc({ id: 'p2', invoiceId: 'i2', amountMinor: 32_000n, provisional: true }),
      ]),
    ).toEqual({
      ok: true,
      value: {
        reversals: [
          { reversesId: 'p1', invoiceId: 'i1', amountMinor: -118_000n, provisional: true },
          { reversesId: 'p2', invoiceId: 'i2', amountMinor: -32_000n, provisional: true },
        ],
        requested: [
          { invoiceId: 'i1', amountMinor: 118_000n },
          { invoiceId: 'i2', amountMinor: 32_000n },
        ],
      },
    });
  });

  it('OQ-05: a cheque with no provisional allocation (all advance) clears with nothing to reverse', () => {
    expect(provisionalClearing([])).toEqual({ ok: true, value: { reversals: [], requested: [] } });
  });

  it('OQ-05: an effective allocation already live means the money took effect before; clearing it again is INVALID_STATE', () => {
    const r = provisionalClearing([alloc({ id: 'a1', invoiceId: 'i1' })]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
  });
});

describe('PAY-05 the date of a cheque status', () => {
  it('PAY-05: a status date on or before today and on or after the previous date is accepted', () => {
    expect(
      checkChequeStatusDate({ date: day('2026-11-20'), today: day('2026-11-26'), notBefore: day('2026-11-20') }),
    ).toEqual({
      ok: true,
      value: '2026-11-20',
    });
  });

  it('PAY-05: a status date in the property-local future, or before the previous date, is VALIDATION_FAILED on date', () => {
    for (const date of ['2026-11-27', '2026-11-19']) {
      const r = checkChequeStatusDate({ date: day(date), today: day('2026-11-26'), notBefore: day('2026-11-20') });
      expect(r.ok, date).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe('VALIDATION_FAILED');
        expect(JSON.stringify(r.error.details)).toContain('date');
      }
    }
  });
});

describe('OQ-103 / PAY-05 the bounce charge', () => {
  it('OQ-103: no charge when the property has none configured', () => {
    expect(bounceChargePlan({ bounceChargeHeadId: null, bounceChargeMinor: null }, new Set(['h1']))).toEqual({
      kind: 'none',
    });
  });

  it('OQ-103: a configured, live charge head and amount give one charge', () => {
    expect(bounceChargePlan({ bounceChargeHeadId: 'h1', bounceChargeMinor: 50_000n }, new Set(['h1']))).toEqual({
      kind: 'charge',
      chargeHeadId: 'h1',
      amountMinor: 50_000n,
    });
  });

  it('slice 1 note m10: a configured head that is no longer live is skipped, never charged', () => {
    expect(bounceChargePlan({ bounceChargeHeadId: 'h1', bounceChargeMinor: 50_000n }, new Set(['h2']))).toEqual({
      kind: 'skipped',
      reason: 'charge_head_inactive',
    });
  });
});

describe('BR-PAY-05 / RCT-06 the receipt watermark', () => {
  it('BR-PAY-05: a provisional receipt is watermarked Subject to Realisation; RCT-06: a cancelled one Cancelled; issued none', () => {
    expect(receiptWatermark('provisional')).toBe('subject_to_realisation');
    expect(receiptWatermark('cancelled')).toBe('cancelled');
    expect(receiptWatermark('issued')).toBeNull();
  });
});

describe('PAY-04 the cheque number', () => {
  it('PAY-04: 1 to 20 letters, digits or hyphens', () => {
    for (const ok of ['000123', 'A-12', '1', '12345678901234567890']) expect(isChequeNumber(ok), ok).toBe(true);
    for (const bad of ['', ' 123', '12 3', '123456789012345678901', '12/3', null, 123])
      expect(isChequeNumber(bad), String(bad)).toBe(false);
  });
});
