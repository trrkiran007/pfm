import type { LocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import {
  COLLECTION_MODES,
  summariseDailyCollections,
  type CollectionPaymentFact,
  type DailyCollections,
} from './daily-collections';

/**
 * I5 slice 7 domain (PAY-10, OQ-99, BR-MNY-01, BR-MNY-06; ADR-0011 with Addenda A to D, ADR-0015 addenda E and F): the daily
 * collection summary for cash handover, by mode and by collector and the cross table of both. Pure and integer only (bigint
 * paise). The inclusion rule: a payment is collected on the property-local day its receipt was issued (the posting day: a
 * success at record or confirmation, a cheque at received); a reversal or a bounce is a separate negative line on the day its
 * receipt was cancelled; a payment waiting for confirmation is shown apart on the day it was recorded and never counted; a
 * rejected, failed or initiated payment has no receipt and is not shown. Synthetic ids only.
 */
const DAY = '2026-11-27' as LocalDate;
const IST = 'Asia/Kolkata';
const A = '0196f4e0-7777-7fff-8aaa-0000000000a1';
const B = '0196f4e0-7777-7fff-8aaa-0000000000b2';
let serial = 0;
const pid = () => `0196f4e0-7777-7fff-8aaa-${String(++serial).padStart(12, '0')}`;

/** An instant given as IST wall-clock time. */
const ist = (wall: string) => new Date(`${wall}+05:30`);

function fact(over: Partial<CollectionPaymentFact> = {}): CollectionPaymentFact {
  return {
    paymentId: pid(),
    channel: 'offline',
    mode: 'cash',
    state: 'success',
    amountMinor: 100_000n,
    recordedBy: A,
    recordedAt: ist('2026-11-27T10:00:00'),
    receipt: { issueDate: DAY, cancelledAt: null },
    ...over,
  };
}
const online = (over: Partial<CollectionPaymentFact> = {}) =>
  fact({ channel: 'online', mode: 'online', recordedBy: null, ...over });

function run(payments: readonly CollectionPaymentFact[], date: LocalDate = DAY): DailyCollections {
  const r = summariseDailyCollections({ date, timeZone: IST, payments });
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.value;
}

const modeOf = (s: DailyCollections, mode: string) => s.byMode.find((m) => m.mode === mode)!;
const staff = (userId: string) => ({ kind: 'staff' as const, userId });

/** The invariant of the slice row: every total is the sum of the cells, and the cells the sum of the lines. */
function expectConsistent(s: DailyCollections, payments: readonly CollectionPaymentFact[]) {
  const sum = (xs: readonly { amountMinor: bigint }[]) => xs.reduce((t, x) => t + x.amountMinor, 0n);
  const count = (xs: readonly { count: number }[]) => xs.reduce((t, x) => t + x.count, 0);
  for (const part of ['collected', 'reversed', 'pending'] as const) {
    expect(sum(s.cells.map((c) => c[part])), part).toBe(s.totals[part].amountMinor);
    expect(count(s.cells.map((c) => c[part])), part).toBe(s.totals[part].count);
    expect(sum(s.byMode.map((c) => c[part])), part).toBe(s.totals[part].amountMinor);
    expect(sum(s.byCollector.map((c) => c[part])), part).toBe(s.totals[part].amountMinor);
    for (const m of s.byMode)
      expect(sum(s.cells.filter((c) => c.mode === m.mode).map((c) => c[part])), `${part} ${m.mode}`).toBe(
        m[part].amountMinor,
      );
  }
  expect(s.totals.netMinor).toBe(s.totals.collected.amountMinor + s.totals.reversed.amountMinor);
  for (const c of s.cells) expect(c.netMinor).toBe(c.collected.amountMinor + c.reversed.amountMinor);
  expect(sum(s.reversals)).toBe(s.totals.reversed.amountMinor);
  expect(sum(s.pendingLines)).toBe(s.totals.pending.amountMinor);
  // Recomputed from the facts by the stated rule, independently of the function.
  const collected = payments.filter((p) => p.receipt?.issueDate === s.date);
  expect(s.totals.collected.amountMinor).toBe(collected.reduce((t, p) => t + p.amountMinor, 0n));
  expect(s.totals.collected.count).toBe(collected.length);
}

describe('PAY-10 daily collection summary by mode and collector', () => {
  it('PAY-10: every mode is listed in a fixed order, the six of them, zero when nothing was collected', () => {
    const s = run([]);
    expect(s.byMode.map((m) => m.mode)).toEqual([...COLLECTION_MODES]);
    expect(COLLECTION_MODES).toEqual(['cash', 'cheque', 'bank_transfer', 'upi', 'demand_draft', 'online']);
    for (const m of s.byMode) {
      expect(m.collected).toEqual({ count: 0, amountMinor: 0n });
      expect(m.reversed).toEqual({ count: 0, amountMinor: 0n });
      expect(m.pending).toEqual({ count: 0, amountMinor: 0n });
      expect(m.netMinor).toBe(0n);
    }
  });

  it('PAY-10: an empty day answers zero totals and no collector, cell or line', () => {
    const s = run([]);
    expect(s.date).toBe(DAY);
    expect(s.totals).toEqual({
      collected: { count: 0, amountMinor: 0n },
      reversed: { count: 0, amountMinor: 0n },
      pending: { count: 0, amountMinor: 0n },
      netMinor: 0n,
    });
    expect(s.byCollector).toEqual([]);
    expect(s.cells).toEqual([]);
    expect(s.reversals).toEqual([]);
    expect(s.pendingLines).toEqual([]);
  });

  it('PAY-10: each mode is totalled on its own (cash, cheque, bank transfer, UPI, demand draft, online)', () => {
    const payments = [
      fact({ mode: 'cash', amountMinor: 10_000n }),
      fact({ mode: 'cash', amountMinor: 5_000n }),
      fact({ mode: 'cheque', state: 'received', amountMinor: 20_000n }),
      fact({ mode: 'bank_transfer', amountMinor: 30_000n }),
      fact({ mode: 'upi', amountMinor: 40_000n }),
      fact({ mode: 'demand_draft', amountMinor: 50_000n }),
      online({ amountMinor: 60_000n }),
    ];
    const s = run(payments);
    expect(modeOf(s, 'cash').collected).toEqual({ count: 2, amountMinor: 15_000n });
    expect(modeOf(s, 'cheque').collected).toEqual({ count: 1, amountMinor: 20_000n });
    expect(modeOf(s, 'bank_transfer').collected).toEqual({ count: 1, amountMinor: 30_000n });
    expect(modeOf(s, 'upi').collected).toEqual({ count: 1, amountMinor: 40_000n });
    expect(modeOf(s, 'demand_draft').collected).toEqual({ count: 1, amountMinor: 50_000n });
    expect(modeOf(s, 'online').collected).toEqual({ count: 1, amountMinor: 60_000n });
    expect(s.totals.collected).toEqual({ count: 7, amountMinor: 215_000n });
    expect(s.totals.netMinor).toBe(215_000n);
    expectConsistent(s, payments);
  });

  it('PAY-10: collectors are the staff who recorded the payment; online payments fall in the gateway bucket with no user', () => {
    const payments = [
      fact({ recordedBy: A, amountMinor: 1_000n }),
      fact({ recordedBy: B, amountMinor: 2_000n }),
      fact({ recordedBy: A, mode: 'upi', amountMinor: 4_000n }),
      // A staff member who opened an order is not its collector: the gateway collected it.
      online({ recordedBy: A, amountMinor: 8_000n }),
    ];
    const s = run(payments);
    expect(s.byCollector.map((c) => c.collector)).toEqual([staff(A), staff(B), { kind: 'gateway' }]);
    expect(s.byCollector[0]!.collected).toEqual({ count: 2, amountMinor: 5_000n });
    expect(s.byCollector[1]!.collected).toEqual({ count: 1, amountMinor: 2_000n });
    expect(s.byCollector[2]!.collected).toEqual({ count: 1, amountMinor: 8_000n });
    expectConsistent(s, payments);
  });

  it('PAY-10: the cross table has one cell per mode and collector that has anything, in mode order then collector order', () => {
    const payments = [
      fact({ recordedBy: B, mode: 'upi', amountMinor: 3n }),
      fact({ recordedBy: A, mode: 'cash', amountMinor: 1n }),
      fact({ recordedBy: B, mode: 'cash', amountMinor: 2n }),
      fact({ recordedBy: A, mode: 'cash', amountMinor: 10n }),
      online({ amountMinor: 7n }),
    ];
    const s = run(payments);
    expect(s.cells.map((c) => [c.mode, c.collector, c.collected.amountMinor])).toEqual([
      ['cash', staff(A), 11n],
      ['cash', staff(B), 2n],
      ['upi', staff(B), 3n],
      ['online', { kind: 'gateway' }, 7n],
    ]);
    expectConsistent(s, payments);
  });

  it('PAY-10: an offline payment with no recorder is unattributed, never merged into a staff member or the gateway', () => {
    const payments = [fact({ recordedBy: null, amountMinor: 9n }), fact({ recordedBy: A, amountMinor: 1n })];
    const s = run(payments);
    expect(s.byCollector.map((c) => c.collector)).toEqual([staff(A), { kind: 'unattributed' }]);
    expectConsistent(s, payments);
  });
});

describe('PAY-10 / ADR-0011 which payments count on the day, by state', () => {
  it('ADR-0011: an offline and an online success count on the day of their receipt (the posting day, ADR-0015 E)', () => {
    const s = run([fact(), online()]);
    expect(s.totals.collected.count).toBe(2);
  });

  it('BR-PAY-05: a cheque counts on the day it was received (its provisional receipt), whatever its later state', () => {
    for (const state of ['received', 'deposited', 'cleared'] as const) {
      const s = run([fact({ mode: 'cheque', state })]);
      expect(s.totals.collected.count, state).toBe(1);
    }
  });

  it('ADR-0015 E: a back-dated payment counts on its posting day, not on its payment date', () => {
    const p = fact({ receipt: { issueDate: '2026-11-28' as LocalDate, cancelledAt: null } });
    expect(run([p]).totals.collected.count).toBe(0);
    expect(run([p], '2026-11-28' as LocalDate).totals.collected.count).toBe(1);
  });

  it('BR-PAY-06 / BR-PAY-07: a payment waiting for confirmation is shown apart on the day it was recorded and never counted', () => {
    const waiting = fact({ state: 'pending_confirmation', receipt: null, amountMinor: 2_500_000n });
    const s = run([waiting, fact({ amountMinor: 1_000n })]);
    expect(s.totals.collected).toEqual({ count: 1, amountMinor: 1_000n });
    expect(s.totals.netMinor).toBe(1_000n);
    expect(s.totals.pending).toEqual({ count: 1, amountMinor: 2_500_000n });
    expect(modeOf(s, 'cash').pending).toEqual({ count: 1, amountMinor: 2_500_000n });
    expect(modeOf(s, 'cash').netMinor).toBe(1_000n);
    expect(s.pendingLines).toEqual([
      { paymentId: waiting.paymentId, mode: 'cash', collector: staff(A), amountMinor: 2_500_000n },
    ]);
    // Recorded another day: not shown on this one.
    const earlier = fact({ state: 'pending_confirmation', receipt: null, recordedAt: ist('2026-11-26T10:00:00') });
    expect(run([earlier]).totals.pending.count).toBe(0);
    expect(run([earlier], '2026-11-26' as LocalDate).totals.pending.count).toBe(1);
  });

  it('OQ-07 / ADR-0011 C: rejected, failed and initiated payments have no receipt and are not shown at all', () => {
    const s = run([
      fact({ state: 'rejected', receipt: null }),
      online({ state: 'failed', receipt: null }),
      online({ state: 'initiated', receipt: null }),
    ]);
    expect(s.totals).toEqual({
      collected: { count: 0, amountMinor: 0n },
      reversed: { count: 0, amountMinor: 0n },
      pending: { count: 0, amountMinor: 0n },
      netMinor: 0n,
    });
    expect(s.cells).toEqual([]);
  });

  it('PAY-07 / RCT-06: a reversal is a separate negative line on the day it took effect; the original day is unchanged', () => {
    const reversed = fact({
      state: 'reversed',
      mode: 'upi',
      amountMinor: 40_000n,
      receipt: { issueDate: DAY, cancelledAt: ist('2026-11-28T11:00:00') },
    });
    const original = run([reversed]);
    expect(original.totals.collected).toEqual({ count: 1, amountMinor: 40_000n });
    expect(original.totals.reversed).toEqual({ count: 0, amountMinor: 0n });
    expect(original.reversals).toEqual([]);
    const next = run([reversed], '2026-11-28' as LocalDate);
    expect(next.totals.collected).toEqual({ count: 0, amountMinor: 0n });
    expect(next.totals.reversed).toEqual({ count: 1, amountMinor: -40_000n });
    expect(next.totals.netMinor).toBe(-40_000n);
    expect(modeOf(next, 'upi').reversed).toEqual({ count: 1, amountMinor: -40_000n });
    expect(next.reversals).toEqual([
      {
        paymentId: reversed.paymentId,
        mode: 'upi',
        collector: staff(A),
        cause: 'payment_reversed',
        amountMinor: -40_000n,
      },
    ]);
    expectConsistent(next, [reversed]);
  });

  it('PAY-05 / RCT-06: a bounce is a negative line of cause cheque_bounced on its day, under the cheque and its collector', () => {
    const bounced = fact({
      mode: 'cheque',
      state: 'bounced',
      recordedBy: B,
      amountMinor: 75_000n,
      receipt: { issueDate: '2026-11-20' as LocalDate, cancelledAt: ist('2026-11-27T16:00:00') },
    });
    const payments = [bounced, fact({ amountMinor: 100_000n })];
    const s = run(payments);
    expect(s.reversals).toEqual([
      {
        paymentId: bounced.paymentId,
        mode: 'cheque',
        collector: staff(B),
        cause: 'cheque_bounced',
        amountMinor: -75_000n,
      },
    ]);
    expect(modeOf(s, 'cheque')).toMatchObject({
      collected: { count: 0, amountMinor: 0n },
      reversed: { count: 1, amountMinor: -75_000n },
      netMinor: -75_000n,
    });
    expect(s.totals.netMinor).toBe(25_000n);
    expectConsistent(s, payments);
  });

  it('PAY-07: a payment collected and reversed on the same day shows both lines, netting to zero', () => {
    const p = fact({ state: 'reversed', receipt: { issueDate: DAY, cancelledAt: ist('2026-11-27T18:00:00') } });
    const s = run([p]);
    expect(s.totals.collected).toEqual({ count: 1, amountMinor: 100_000n });
    expect(s.totals.reversed).toEqual({ count: 1, amountMinor: -100_000n });
    expect(s.totals.netMinor).toBe(0n);
    expect(s.cells).toHaveLength(1);
    expect(s.cells[0]!.netMinor).toBe(0n);
  });

  it('RCT-06: a cancelled receipt whose payment is neither bounced nor reversed is refused as an inconsistent fact', () => {
    const r = summariseDailyCollections({
      date: DAY,
      timeZone: IST,
      payments: [fact({ state: 'success', receipt: { issueDate: DAY, cancelledAt: ist('2026-11-27T12:00:00') } })],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
  });
});

describe('BR-MNY-06 the day is the property-local day', () => {
  it('BR-MNY-06: a reversal at 00:00:00 IST belongs to that day and one at 23:59:59 IST to the same day', () => {
    const at = (wall: string) =>
      fact({ state: 'reversed', receipt: { issueDate: '2026-11-01' as LocalDate, cancelledAt: ist(wall) } });
    const first = at('2026-11-27T00:00:00');
    const last = at('2026-11-27T23:59:59');
    const before = at('2026-11-26T23:59:59');
    const after = at('2026-11-28T00:00:00');
    const s = run([first, last, before, after]);
    expect(s.reversals.map((l) => l.paymentId).sort()).toEqual([first.paymentId, last.paymentId].sort());
    // 00:00 IST is 18:30 UTC of the day before: a UTC day would have put it on the 26th.
    expect(first.receipt!.cancelledAt!.toISOString()).toBe('2026-11-26T18:30:00.000Z');
  });

  it('BR-MNY-06: a payment recorded at 00:00:00 and one at 23:59:59 IST wait on that day; 18:29:59 UTC the day before does not', () => {
    const pending = (at: Date) => fact({ state: 'pending_confirmation', receipt: null, recordedAt: at });
    const s = run([
      pending(ist('2026-11-27T00:00:00')),
      pending(ist('2026-11-27T23:59:59')),
      pending(new Date('2026-11-26T18:29:59Z')),
      pending(new Date('2026-11-27T18:30:00Z')),
    ]);
    expect(s.totals.pending.count).toBe(2);
  });

  it('BR-MNY-06: another time zone moves the boundary (UTC property)', () => {
    const r = summariseDailyCollections({
      date: DAY,
      timeZone: 'UTC',
      payments: [
        fact({ state: 'pending_confirmation', receipt: null, recordedAt: ist('2026-11-27T02:00:00') }),
        fact({ state: 'pending_confirmation', receipt: null, recordedAt: ist('2026-11-28T02:00:00') }),
      ],
    });
    expect(r.ok && r.value.totals.pending.count).toBe(1);
  });
});

describe('BR-MNY-01 integer arithmetic only', () => {
  it('BR-MNY-01: amounts beyond 2^53 add up exactly in bigint', () => {
    const big = 2n ** 62n;
    const payments = [fact({ amountMinor: big }), fact({ amountMinor: big }), fact({ amountMinor: 1n })];
    const s = run(payments);
    expect(s.totals.collected.amountMinor).toBe(2n ** 63n + 1n);
    expect(typeof s.totals.collected.amountMinor).toBe('bigint');
    expectConsistent(s, payments);
  });

  it('BR-MNY-01: a non-positive or non-integer amount is refused (VALIDATION_FAILED)', () => {
    for (const amountMinor of [0n, -1n]) {
      const r = summariseDailyCollections({ date: DAY, timeZone: IST, payments: [fact({ amountMinor })] });
      expect(r.ok, String(amountMinor)).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
    }
    const r = summariseDailyCollections({
      date: DAY,
      timeZone: IST,
      payments: [fact({ amountMinor: 1.5 as unknown as bigint })],
    });
    expect(r.ok).toBe(false);
  });

  it('PAY-10: the order of the facts does not change the answer', () => {
    const payments = [
      fact({ recordedBy: B, mode: 'upi' }),
      online(),
      fact({ recordedBy: A }),
      fact({ mode: 'cheque', state: 'bounced', receipt: { issueDate: DAY, cancelledAt: ist('2026-11-27T20:00:00') } }),
      fact({ state: 'pending_confirmation', receipt: null }),
    ];
    expect(run([...payments].reverse())).toEqual(run(payments));
  });
});
