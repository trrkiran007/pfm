import { describe, expect, it } from 'vitest';
import {
  FLAGGED_SETTLEMENT_OUTCOMES,
  SETTLEMENT_OUTCOMES,
  matchSettlement,
  type SettlementLine,
  type SettlementPayment,
} from './settlement-matching';

/**
 * I5 slice 9 domain (PAY-11, OQ-99, BR-MNY-01, NFR-13): matching a gateway settlement report to our online payments. Pure and
 * integer only. A report line of type `payment` is matched by its gateway payment id to one of our captured online payments
 * (state `success` or `reversed`: the money was captured at the gateway either way) and its gross amount compared with what we
 * ordered (the amount plus any convenience fee, PAY-09): `matched`, `amount_mismatch` or `unknown` (not ours). A second line of a
 * payment already seen is `duplicate_line`. A line of another type (a refund, an adjustment) is `ignored`. Each of our payments in
 * the import's period that no line names is `missing`. Everything but `matched` and `ignored` is flagged; nothing here changes a
 * payment (the caller only records and alerts). Synthetic ids only.
 */
const line = (over: Partial<SettlementLine> & { lineNo: number }): SettlementLine => ({
  type: 'payment',
  gatewayPaymentId: `pay_SYNTH${String(over.lineNo).padStart(8, '0')}`,
  amountMinor: 100_000n,
  feeMinor: 2_000n,
  taxMinor: 360n,
  ...over,
});
const ours = (n: number, expectedMinor = 100_000n): SettlementPayment => ({
  paymentId: `0196f4e0-9999-7fff-8aaa-${String(n).padStart(12, '0')}`,
  gatewayPaymentId: `pay_SYNTH${String(n).padStart(8, '0')}`,
  expectedMinor,
});

describe('PAY-11 settlement matching', () => {
  it('PAY-11: the outcomes and the flagged ones are fixed', () => {
    expect([...SETTLEMENT_OUTCOMES]).toEqual([
      'matched',
      'amount_mismatch',
      'unknown',
      'missing',
      'duplicate_line',
      'ignored',
      'awaiting_settlement',
      'non_payment_entry',
    ]);
    expect([...FLAGGED_SETTLEMENT_OUTCOMES]).toEqual([
      'amount_mismatch',
      'unknown',
      'missing',
      'duplicate_line',
      'non_payment_entry',
    ]);
  });

  it('PAY-11: a line naming our payment with the same gross amount is matched', () => {
    const r = matchSettlement({ lines: [line({ lineNo: 1 })], payments: [ours(1)] });
    expect(r.results).toEqual([
      {
        lineNo: 1,
        gatewayPaymentId: 'pay_SYNTH00000001',
        paymentId: ours(1).paymentId,
        outcome: 'matched',
        reportedMinor: 100_000n,
        expectedMinor: 100_000n,
      },
    ]);
    expect(r.counts.matched).toBe(1);
    expect(r.flagged).toBe(0);
  });

  it('PAY-11 / PAY-09: the expected amount includes the convenience fee the payer bore', () => {
    const r = matchSettlement({ lines: [line({ lineNo: 1, amountMinor: 102_000n })], payments: [ours(1, 102_000n)] });
    expect(r.results[0]!.outcome).toBe('matched');
  });

  it('PAY-11: a line with another gross amount is amount_mismatch and flagged', () => {
    const r = matchSettlement({ lines: [line({ lineNo: 1, amountMinor: 99_999n })], payments: [ours(1)] });
    expect(r.results[0]).toMatchObject({ outcome: 'amount_mismatch', reportedMinor: 99_999n, expectedMinor: 100_000n });
    expect(r.flagged).toBe(1);
  });

  it('PAY-11: a line naming a payment we do not know is unknown and flagged', () => {
    const r = matchSettlement({ lines: [line({ lineNo: 1 })], payments: [] });
    expect(r.results[0]).toMatchObject({ outcome: 'unknown', paymentId: null, expectedMinor: null });
    expect(r.flagged).toBe(1);
  });

  it('PAY-11: our payment that no line names is missing and flagged, after the lines', () => {
    const r = matchSettlement({ lines: [line({ lineNo: 1 })], payments: [ours(1), ours(2)] });
    expect(r.results.map((x) => x.outcome)).toEqual(['matched', 'missing']);
    expect(r.results[1]).toEqual({
      lineNo: null,
      gatewayPaymentId: 'pay_SYNTH00000002',
      paymentId: ours(2).paymentId,
      outcome: 'missing',
      reportedMinor: null,
      expectedMinor: 100_000n,
    });
  });

  it('PAY-11: a second line of the same payment is duplicate_line and flagged; the first still matches', () => {
    const r = matchSettlement({
      lines: [line({ lineNo: 1 }), line({ lineNo: 2, gatewayPaymentId: 'pay_SYNTH00000001' })],
      payments: [ours(1)],
    });
    expect(r.results.map((x) => x.outcome)).toEqual(['matched', 'duplicate_line']);
    expect(r.flagged).toBe(1);
  });

  it('PAY-11 / R7: a refund or adjustment line is non_payment_entry and flagged, and never matches a payment', () => {
    const r = matchSettlement({
      lines: [line({ lineNo: 1, type: 'refund' }), line({ lineNo: 2, type: 'adjustment', gatewayPaymentId: null })],
      payments: [],
    });
    expect(r.results.map((x) => x.outcome)).toEqual(['non_payment_entry', 'non_payment_entry']);
    expect(r.flagged).toBe(2);
  });

  it('PAY-11: a payment line without a payment id is unknown', () => {
    const r = matchSettlement({ lines: [line({ lineNo: 1, gatewayPaymentId: null })], payments: [] });
    expect(r.results[0]!.outcome).toBe('unknown');
  });

  it('PAY-11: the counts add up to the results, every outcome counted', () => {
    const r = matchSettlement({
      lines: [
        line({ lineNo: 1 }),
        line({ lineNo: 2, amountMinor: 1n, gatewayPaymentId: 'pay_SYNTH00000002' }),
        line({ lineNo: 3, gatewayPaymentId: 'pay_NOTOURS00001' }),
        line({ lineNo: 4, gatewayPaymentId: 'pay_SYNTH00000001' }),
        line({ lineNo: 5, type: 'transfer' }),
      ],
      payments: [ours(1), ours(2), ours(3)],
    });
    expect(r.counts).toEqual({
      matched: 1,
      amount_mismatch: 1,
      unknown: 1,
      missing: 1,
      duplicate_line: 1,
      ignored: 1,
      awaiting_settlement: 0,
      non_payment_entry: 0,
    });
    expect(r.flagged).toBe(4);
    expect(Object.values(r.counts).reduce((a, b) => a + b, 0)).toBe(r.results.length);
  });

  it('PAY-11: an empty report flags every payment of ours as missing', () => {
    const r = matchSettlement({ lines: [], payments: [ours(1)] });
    expect(r.results.map((x) => x.outcome)).toEqual(['missing']);
  });

  it('PAY-11 / BR-MNY-01: amounts are bigint paise; a number is refused', () => {
    expect(() =>
      matchSettlement({ lines: [line({ lineNo: 1, amountMinor: 5 as unknown as bigint })], payments: [] }),
    ).toThrow(TypeError);
  });
});
