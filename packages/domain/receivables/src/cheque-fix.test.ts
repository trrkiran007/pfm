import { describe, expect, it } from 'vitest';
import {
  bounceChargeDecision,
  bounceWithCredit,
  chequeDuplicateKeyOf,
  clearanceFit,
  expectedReceiptState,
  lotCreditReversal,
  paymentRealisation,
  readsBounceParty,
  type PaymentAllocationFact,
} from './cheque';

/**
 * I5 slice 3 fix pass (OQ-126, OQ-127, OQ-128, OQ-130, OQ-131, OQ-132, OQ-133; architect M1, M3, m2, m3, m4): the pure rules the
 * fix adds. A bounce reverses the lot's credit applications newest first before the lot (OQ-126); the bounce charge outcome
 * labels and the waiver (OQ-131, OQ-133); a clearance places what still fits and the rest goes to advance (OQ-132); the
 * duplicate cheque key (OQ-130); the realisation marker of `payment.succeeded.v1` (OQ-128); the receipt state the reconciliation
 * expects (architect m4). Bigint paise, synthetic ids only.
 */
const alloc = (over: Partial<PaymentAllocationFact> & Pick<PaymentAllocationFact, 'id' | 'invoiceId'>) => ({
  amountMinor: 118_000n,
  provisional: false,
  reversesId: null,
  ...over,
});

describe('OQ-126 a bounce reverses the credit applications of its lot', () => {
  it('OQ-126: the live applications of the lot are reversed newest first, the invoices reopened by the machine, the lot made whole', () => {
    const r = lotCreditReversal({
      lots: [{ lotId: 'l1', originalMinor: 82_000n, remainingMinor: 0n }],
      applications: [
        { id: 'c1', lotId: 'l1', invoiceId: 'i2', amountMinor: 50_000n, appliedAt: '2026-11-30T18:30:00.000Z' },
        { id: 'c2', lotId: 'l1', invoiceId: 'i3', amountMinor: 32_000n, appliedAt: '2026-12-31T18:30:00.000Z' },
      ],
      invoices: [
        { invoiceId: 'i2', totalMinor: 118_000n, paidMinor: 50_000n, state: 'partially_paid' },
        { invoiceId: 'i3', totalMinor: 32_000n, paidMinor: 32_000n, state: 'paid' },
      ],
    });
    expect(r.ok && r.value).toEqual({
      reversals: [
        { reversesId: 'c2', lotId: 'l1', invoiceId: 'i3', amountMinor: -32_000n },
        { reversesId: 'c1', lotId: 'l1', invoiceId: 'i2', amountMinor: -50_000n },
      ],
      invoices: [
        { invoiceId: 'i2', amountMinor: 50_000n, paidAfterMinor: 0n, stateAfter: 'posted' },
        { invoiceId: 'i3', amountMinor: 32_000n, paidAfterMinor: 0n, stateAfter: 'posted' },
      ],
      appliedMinor: 82_000n,
      lots: [{ lotId: 'l1', originalMinor: 82_000n, remainingMinor: 82_000n }],
      ledger: { balanceDelta: 82_000n, advanceDelta: 82_000n },
    });
  });

  it('OQ-126: a partial application keeps the invoice partially paid when another payment also settles it', () => {
    const r = lotCreditReversal({
      lots: [{ lotId: 'l1', originalMinor: 50_000n, remainingMinor: 30_000n }],
      applications: [
        { id: 'c1', lotId: 'l1', invoiceId: 'i2', amountMinor: 20_000n, appliedAt: '2026-12-01T00:00:00Z' },
      ],
      invoices: [{ invoiceId: 'i2', totalMinor: 118_000n, paidMinor: 118_000n, state: 'paid' }],
    });
    expect(r.ok && r.value.invoices).toEqual([
      { invoiceId: 'i2', amountMinor: 20_000n, paidAfterMinor: 98_000n, stateAfter: 'partially_paid' },
    ]);
    expect(r.ok && r.value.lots).toEqual([{ lotId: 'l1', originalMinor: 50_000n, remainingMinor: 50_000n }]);
  });

  it('OQ-126 / BR-MNY-04: applications that do not account for what the lot lost, an unread invoice or a cancelled one are INVALID_STATE', () => {
    const short = lotCreditReversal({
      lots: [{ lotId: 'l1', originalMinor: 50_000n, remainingMinor: 0n }],
      applications: [{ id: 'c1', lotId: 'l1', invoiceId: 'i2', amountMinor: 20_000n, appliedAt: 'x' }],
      invoices: [{ invoiceId: 'i2', totalMinor: 20_000n, paidMinor: 20_000n, state: 'paid' }],
    });
    expect(short.ok).toBe(false);
    if (!short.ok) expect(short.error.code).toBe('INVALID_STATE');
    const unread = lotCreditReversal({
      lots: [{ lotId: 'l1', originalMinor: 20_000n, remainingMinor: 0n }],
      applications: [{ id: 'c1', lotId: 'l1', invoiceId: 'i2', amountMinor: 20_000n, appliedAt: 'x' }],
      invoices: [],
    });
    expect(unread.ok).toBe(false);
    const cancelled = lotCreditReversal({
      lots: [{ lotId: 'l1', originalMinor: 20_000n, remainingMinor: 0n }],
      applications: [{ id: 'c1', lotId: 'l1', invoiceId: 'i2', amountMinor: 20_000n, appliedAt: 'x' }],
      invoices: [{ invoiceId: 'i2', totalMinor: 20_000n, paidMinor: 20_000n, state: 'cancelled' }],
    });
    expect(cancelled.ok).toBe(false);
  });

  it('OQ-126 / E2E-04: the month-end case: the cheque paid two invoices, its lot paid the next one; one combined ledger delta', () => {
    const r = bounceWithCredit({
      amountMinor: 250_000n,
      moneyInEffect: true,
      allocations: [alloc({ id: 'a1', invoiceId: 'i1' }), alloc({ id: 'a2', invoiceId: 'i2' })],
      lots: [{ lotId: 'l1', originalMinor: 14_000n, remainingMinor: 0n }],
      applications: [{ id: 'c1', lotId: 'l1', invoiceId: 'i3', amountMinor: 14_000n, appliedAt: 'x' }],
      invoices: [
        { invoiceId: 'i1', totalMinor: 118_000n, paidMinor: 118_000n, state: 'paid' },
        { invoiceId: 'i2', totalMinor: 118_000n, paidMinor: 118_000n, state: 'paid' },
        { invoiceId: 'i3', totalMinor: 118_000n, paidMinor: 14_000n, state: 'partially_paid' },
      ],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.credit.reversals).toEqual([
      { reversesId: 'c1', lotId: 'l1', invoiceId: 'i3', amountMinor: -14_000n },
    ]);
    expect(r.value.bounce.lotReversals).toEqual([{ lotId: 'l1', amountMinor: 14_000n }]);
    expect(r.value.invoices).toEqual([
      { invoiceId: 'i1', paidAfterMinor: 0n, stateAfter: 'posted' },
      { invoiceId: 'i2', paidAfterMinor: 0n, stateAfter: 'posted' },
      { invoiceId: 'i3', paidAfterMinor: 0n, stateAfter: 'posted' },
    ]);
    // Dues: +236,000 (allocations) +14,000 (credit back); advance: +14,000 (credit back) -14,000 (the lot) = 0.
    expect(r.value.ledger).toEqual({ balanceDelta: 250_000n, advanceDelta: 0n });
  });

  it('OQ-126: an invoice the cheque paid and the lot also paid is reopened once, from its state after both reversals', () => {
    const r = bounceWithCredit({
      amountMinor: 60_000n,
      moneyInEffect: true,
      allocations: [alloc({ id: 'a1', invoiceId: 'i1', amountMinor: 40_000n })],
      lots: [{ lotId: 'l1', originalMinor: 20_000n, remainingMinor: 10_000n }],
      applications: [{ id: 'c1', lotId: 'l1', invoiceId: 'i1', amountMinor: 10_000n, appliedAt: 'x' }],
      invoices: [{ invoiceId: 'i1', totalMinor: 100_000n, paidMinor: 50_000n, state: 'partially_paid' }],
    });
    expect(r.ok && r.value.invoices).toEqual([{ invoiceId: 'i1', paidAfterMinor: 0n, stateAfter: 'posted' }]);
    expect(r.ok && r.value.ledger).toEqual({ balanceDelta: 50_000n, advanceDelta: -10_000n });
  });

  it('OQ-05: with the money not in effect nothing but the provisional rows is reversed and there is no ledger delta', () => {
    const r = bounceWithCredit({
      amountMinor: 10_000n,
      moneyInEffect: false,
      allocations: [alloc({ id: 'p1', invoiceId: 'i1', amountMinor: 10_000n, provisional: true })],
      lots: [],
      applications: [],
      invoices: [],
    });
    expect(r.ok && r.value.ledger).toBeNull();
    expect(r.ok && r.value.invoices).toEqual([]);
    expect(r.ok && r.value.credit.reversals).toEqual([]);
  });
});

describe('OQ-131 / OQ-133 the bounce charge outcome', () => {
  const settings = { bounceChargeHeadId: 'h1', bounceChargeMinor: 50_000n };
  const live = new Set(['h1']);

  it('OQ-133: the other contexts are read only when a charge is configured and not waived', () => {
    expect(readsBounceParty(settings, false)).toBe(true);
    expect(readsBounceParty(settings, true)).toBe(false);
    expect(readsBounceParty({ bounceChargeHeadId: null, bounceChargeMinor: null }, false)).toBe(false);
  });

  it('OQ-131: a waiver of a configured charge is recorded as waived; with nothing configured it stays none', () => {
    expect(bounceChargeDecision({ settings, liveHeadIds: live, waive: true, party: null })).toEqual({
      kind: 'skipped',
      outcome: 'waived',
    });
    expect(
      bounceChargeDecision({
        settings: { bounceChargeHeadId: null, bounceChargeMinor: null },
        liveHeadIds: live,
        waive: true,
        party: null,
      }),
    ).toEqual({ kind: 'none' });
  });

  it('OQ-133: an inactive head, a unit not billable, an archived member and a party that changed have their own labels', () => {
    expect(bounceChargeDecision({ settings, liveHeadIds: new Set(), waive: false, party: 'billable' })).toEqual({
      kind: 'skipped',
      outcome: 'charge_head_inactive',
    });
    for (const party of ['unit_not_billable', 'member_archived', 'party_mismatch'] as const)
      expect(bounceChargeDecision({ settings, liveHeadIds: live, waive: false, party }), party).toEqual({
        kind: 'skipped',
        outcome: party,
      });
    expect(bounceChargeDecision({ settings, liveHeadIds: live, waive: false, party: null })).toEqual({
      kind: 'skipped',
      outcome: 'party_mismatch',
    });
  });

  it('OQ-103: a configured live head and a billable party give one charge', () => {
    expect(bounceChargeDecision({ settings, liveHeadIds: live, waive: false, party: 'billable' })).toEqual({
      kind: 'charge',
      chargeHeadId: 'h1',
      amountMinor: 50_000n,
    });
  });
});

describe('OQ-132 a clearance places what still fits; the rest goes to advance', () => {
  it('OQ-132: each provisional amount is cut to what its invoice still has open; the cut is reported', () => {
    expect(
      clearanceFit(
        [
          { invoiceId: 'i1', amountMinor: 118_000n },
          { invoiceId: 'i2', amountMinor: 32_000n },
          { invoiceId: 'i3', amountMinor: 5_000n },
        ],
        [
          { invoiceId: 'i1', openMinor: 118_000n },
          { invoiceId: 'i2', openMinor: 12_000n },
        ],
      ),
    ).toEqual({
      fitted: [
        { invoiceId: 'i1', amountMinor: 118_000n },
        { invoiceId: 'i2', amountMinor: 12_000n },
      ],
      unplacedMinor: 25_000n,
    });
  });

  it('OQ-132: everything still fits (the normal case): nothing is cut', () => {
    expect(clearanceFit([{ invoiceId: 'i1', amountMinor: 10n }], [{ invoiceId: 'i1', openMinor: 10n }])).toEqual({
      fitted: [{ invoiceId: 'i1', amountMinor: 10n }],
      unplacedMinor: 0n,
    });
  });
});

describe('OQ-130 the duplicate cheque key', () => {
  it('OQ-130: the bank is trimmed, lower-cased and its spaces collapsed; the number trimmed and lower-cased', () => {
    expect(chequeDuplicateKeyOf('  Synthetic   Test Bank ', ' 00012a ')).toEqual({
      bank: 'synthetic test bank',
      number: '00012a',
    });
  });

  it('OQ-130: no key without both a bank and a number', () => {
    expect(chequeDuplicateKeyOf(null, '000123')).toBeNull();
    expect(chequeDuplicateKeyOf('Bank', null)).toBeNull();
    expect(chequeDuplicateKeyOf('   ', '000123')).toBeNull();
  });
});

describe('OQ-128 the realisation of a payment and architect m4 the receipt state', () => {
  it('OQ-128: a cheque whose money took effect before clearance is subject to realisation; everything else is final', () => {
    expect(paymentRealisation({ mode: 'cheque', state: 'received' })).toBe('subject_to_realisation');
    expect(paymentRealisation({ mode: 'cheque', state: 'deposited' })).toBe('subject_to_realisation');
    expect(paymentRealisation({ mode: 'cheque', state: 'cleared' })).toBe('final');
    expect(paymentRealisation({ mode: 'cash', state: 'success' })).toBe('final');
  });

  it('architect m4 (R-01): the receipt state each payment state implies; none where no receipt is expected yet', () => {
    expect(expectedReceiptState({ mode: 'cheque', state: 'received' })).toBe('provisional');
    expect(expectedReceiptState({ mode: 'cheque', state: 'deposited' })).toBe('provisional');
    expect(expectedReceiptState({ mode: 'cheque', state: 'cleared' })).toBe('issued');
    expect(expectedReceiptState({ mode: 'cheque', state: 'bounced' })).toBe('cancelled');
    expect(expectedReceiptState({ mode: 'upi', state: 'success' })).toBe('issued');
    expect(expectedReceiptState({ mode: 'cheque', state: 'pending_confirmation' })).toBeNull();
    expect(expectedReceiptState({ mode: 'cash', state: 'rejected' })).toBeNull();
  });
});
