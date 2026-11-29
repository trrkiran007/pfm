import { addDays, type LocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SETTLEMENT_LAG_DAYS,
  FLAGGED_SETTLEMENT_OUTCOMES,
  MAX_SETTLEMENT_LAG_DAYS,
  SETTLEMENT_OUTCOMES,
  isSettlementLagDays,
  matchSettlement,
  settlementWindow,
  type SettlementLine,
  type SettlementPayment,
} from './settlement-matching';

/**
 * I5 slice 9 fix (PAY-11, owner rulings R6 and R7, 2026-11-29). R6: the import period means settlement days; a payment captured
 * on day C settles on C + lag (a stored per-property lag, default 3 days), so the report of settlement days [from, to] should name
 * the payments captured from (from - lag) to (to - lag); one captured later than (to - lag) is `awaiting_settlement`, neither
 * flagged nor alerted; only an older unnamed one is `missing`. R7: only `payment` lines are matched; settlement and transfer
 * totals pass (`ignored`); every refund, adjustment, dispute or chargeback line (and any other entry type) is
 * `non_payment_entry`, flagged and alerted. Synthetic ids only.
 */
const d = (s: string) => s as LocalDate;
const line = (over: Partial<SettlementLine> & { lineNo: number }): SettlementLine => ({
  type: 'payment',
  gatewayPaymentId: `pay_SYNTH${String(over.lineNo).padStart(8, '0')}`,
  amountMinor: 100_000n,
  feeMinor: 2_000n,
  taxMinor: 360n,
  ...over,
});
const ours = (n: number, capturedOn: string, expectedMinor = 100_000n): SettlementPayment => ({
  paymentId: `0196f4e0-9999-7fff-8aaa-${String(n).padStart(12, '0')}`,
  gatewayPaymentId: `pay_SYNTH${String(n).padStart(8, '0')}`,
  expectedMinor,
  capturedOn: d(capturedOn),
});

describe('PAY-11 R6 settlement lag: awaiting_settlement', () => {
  it('R6: the outcomes gain awaiting_settlement and non_payment_entry (appended); only the second is flagged', () => {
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

  it('R6 / R9: the lag is a whole number of days from 0 to 30, 5 by default', () => {
    expect(DEFAULT_SETTLEMENT_LAG_DAYS).toBe(5);
    expect(MAX_SETTLEMENT_LAG_DAYS).toBe(30);
    for (const ok of [0, 1, 3, 30]) expect(isSettlementLagDays(ok), String(ok)).toBe(true);
    for (const bad of [-1, 31, 1.5, '3', null, Number.NaN]) expect(isSettlementLagDays(bad), String(bad)).toBe(false);
  });

  it('R6: settlement days [from, to] with lag L expect the captures from (from - L) to (to - L); later ones are awaiting', () => {
    expect(settlementWindow(d('2026-11-20'), d('2026-11-27'), 3)).toEqual({
      capturedFrom: '2026-11-17',
      capturedTo: '2026-11-27',
      awaitingFrom: '2026-11-25',
    });
    // Lag 0: the captures of the period itself, none awaiting.
    expect(settlementWindow(d('2026-11-27'), d('2026-11-27'), 0)).toEqual({
      capturedFrom: '2026-11-27',
      capturedTo: '2026-11-27',
      awaitingFrom: '2026-11-28',
    });
    // Across a month and a year end.
    expect(settlementWindow(d('2027-01-01'), d('2027-01-02'), 3)).toEqual({
      capturedFrom: '2026-12-29',
      capturedTo: '2027-01-02',
      awaitingFrom: '2026-12-31',
    });
  });

  it('R6: at the boundary, an unnamed capture on (to - lag) is missing and flagged; one on (to - lag + 1) is awaiting, not flagged', () => {
    const w = settlementWindow(d('2026-11-27'), d('2026-11-27'), 3);
    const r = matchSettlement({
      lines: [],
      payments: [ours(1, '2026-11-24'), ours(2, '2026-11-25'), ours(3, '2026-11-27')],
      awaitingFrom: w.awaitingFrom,
    });
    expect(r.results.map((x) => [x.gatewayPaymentId, x.outcome])).toEqual([
      ['pay_SYNTH00000001', 'missing'],
      ['pay_SYNTH00000002', 'awaiting_settlement'],
      ['pay_SYNTH00000003', 'awaiting_settlement'],
    ]);
    expect(r.results[1]).toEqual({
      lineNo: null,
      gatewayPaymentId: 'pay_SYNTH00000002',
      paymentId: ours(2, '2026-11-25').paymentId,
      outcome: 'awaiting_settlement',
      reportedMinor: null,
      expectedMinor: 100_000n,
    });
    expect(r.counts.awaiting_settlement).toBe(2);
    expect(r.counts.missing).toBe(1);
    expect(r.flagged).toBe(1);
  });

  it('R6: a capture still awaiting that the report already names is matched as usual (the lag never hides a line)', () => {
    const r = matchSettlement({
      lines: [line({ lineNo: 2, gatewayPaymentId: 'pay_SYNTH00000002' })],
      payments: [ours(2, '2026-11-27')],
      awaitingFrom: d('2026-11-25'),
    });
    expect(r.results.map((x) => x.outcome)).toEqual(['matched']);
    expect(r.flagged).toBe(0);
  });

  it('R6: without a boundary (none given) every unnamed payment is missing, as before', () => {
    const r = matchSettlement({ lines: [], payments: [ours(1, '2026-11-27')] });
    expect(r.results.map((x) => x.outcome)).toEqual(['missing']);
  });

  it('R6: the window takes the lag as given; a lag outside 0 to 30 throws (the caller validated it)', () => {
    expect(() => settlementWindow(d('2026-11-27'), d('2026-11-27'), 31)).toThrow(RangeError);
    expect(addDays(d('2026-11-27'), -3)).toBe('2026-11-24');
  });
});

describe('PAY-11 R7 line types', () => {
  it.each(['refund', 'adjustment', 'dispute', 'chargeback'])(
    'R7: a %s line is non_payment_entry, flagged, and never matches a payment',
    (type) => {
      const r = matchSettlement({
        lines: [line({ lineNo: 2, type, gatewayPaymentId: null })],
        payments: [],
      });
      expect(r.results).toEqual([
        {
          lineNo: 2,
          gatewayPaymentId: null,
          paymentId: null,
          outcome: 'non_payment_entry',
          reportedMinor: 100_000n,
          expectedMinor: null,
        },
      ]);
      expect(r.flagged).toBe(1);
    },
  );

  it.each(['settlement', 'transfer'])('R7: a %s total passes (ignored, not flagged)', (type) => {
    const r = matchSettlement({ lines: [line({ lineNo: 2, type, gatewayPaymentId: null })], payments: [] });
    expect(r.results.map((x) => x.outcome)).toEqual(['ignored']);
    expect(r.flagged).toBe(0);
  });

  it('R7: an entry type the report adds later is flagged for review, never silently passed', () => {
    const r = matchSettlement({
      lines: [line({ lineNo: 2, type: 'credit_note', gatewayPaymentId: null })],
      payments: [],
    });
    expect(r.results[0]!.outcome).toBe('non_payment_entry');
    expect(r.flagged).toBe(1);
  });

  it('R7: a refund line naming our payment does not count as a line of that payment (it is still missing)', () => {
    const r = matchSettlement({
      lines: [line({ lineNo: 2, type: 'refund', gatewayPaymentId: null })],
      payments: [ours(1, '2026-11-20')],
      awaitingFrom: d('2026-11-25'),
    });
    expect(r.results.map((x) => x.outcome)).toEqual(['non_payment_entry', 'missing']);
    expect(r.flagged).toBe(2);
  });

  it('R7: every outcome is counted once; counts add up to the results', () => {
    const r = matchSettlement({
      lines: [
        line({ lineNo: 2 }),
        line({ lineNo: 3, type: 'refund', gatewayPaymentId: null }),
        line({ lineNo: 4, type: 'settlement', gatewayPaymentId: null }),
      ],
      payments: [ours(1, '2026-11-20'), ours(5, '2026-11-20'), ours(6, '2026-11-26')],
      awaitingFrom: d('2026-11-25'),
    });
    expect(r.counts).toEqual({
      matched: 0,
      amount_mismatch: 0,
      unknown: 1,
      missing: 2,
      duplicate_line: 0,
      ignored: 1,
      awaiting_settlement: 1,
      non_payment_entry: 1,
    });
    expect(Object.values(r.counts).reduce((a, b) => a + b, 0)).toBe(r.results.length);
    expect(r.flagged).toBe(4);
  });
});
