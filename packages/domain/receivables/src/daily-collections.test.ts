import type { LocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import {
  COLLECTION_MODES,
  MAX_COLLECTION_LINES,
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
    pendingSince: null,
    rejectedAt: null,
    receipt: { issueDate: DAY, cancelledOn: null },
    ...over,
  };
}
const online = (over: Partial<CollectionPaymentFact> = {}) =>
  fact({ channel: 'online', mode: 'online', recordedBy: null, ...over });
/** OQ-169: a payment recorded waiting for confirmation at `since` and still waiting (no receipt, no rejection). */
const waitingSince = (since: Date, over: Partial<CollectionPaymentFact> = {}) =>
  fact({ state: 'pending_confirmation', receipt: null, pendingSince: since, ...over });
const ZERO = { count: 0, amountMinor: 0n };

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
  for (const part of ['collected', 'subjectToRealisation', 'reversed', 'pending'] as const) {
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
  // OQ-167: the figure subject to realisation is the cheque part of collected, in every row.
  const cheques = collected.filter((p) => p.mode === 'cheque');
  expect(s.totals.subjectToRealisation.amountMinor).toBe(cheques.reduce((t, p) => t + p.amountMinor, 0n));
  for (const c of s.cells) expect(c.subjectToRealisation).toEqual(c.mode === 'cheque' ? c.collected : ZERO);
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
      subjectToRealisation: { count: 0, amountMinor: 0n },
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
    const p = fact({ receipt: { issueDate: '2026-11-28' as LocalDate, cancelledOn: null } });
    expect(run([p]).totals.collected.count).toBe(0);
    expect(run([p], '2026-11-28' as LocalDate).totals.collected.count).toBe(1);
  });

  it('BR-PAY-06 / BR-PAY-07: a payment waiting for confirmation is shown apart on the day it was recorded and never counted', () => {
    const waiting = waitingSince(ist('2026-11-27T10:00:00'), { amountMinor: 2_500_000n });
    const s = run([waiting, fact({ amountMinor: 1_000n })]);
    expect(s.totals.collected).toEqual({ count: 1, amountMinor: 1_000n });
    expect(s.totals.netMinor).toBe(1_000n);
    expect(s.totals.pending).toEqual({ count: 1, amountMinor: 2_500_000n });
    expect(modeOf(s, 'cash').pending).toEqual({ count: 1, amountMinor: 2_500_000n });
    expect(modeOf(s, 'cash').netMinor).toBe(1_000n);
    expect(s.pendingLines).toEqual([
      { paymentId: waiting.paymentId, mode: 'cash', collector: staff(A), amountMinor: 2_500_000n },
    ]);
    // OQ-169: recorded the day after, it was not pending at this day's end.
    const later = waitingSince(ist('2026-11-28T10:00:00'));
    expect(run([later]).totals.pending.count).toBe(0);
    expect(run([later], '2026-11-28' as LocalDate).totals.pending.count).toBe(1);
  });

  it('OQ-07 / ADR-0011 C: rejected, failed and initiated payments have no receipt and are not shown at all', () => {
    const s = run([
      fact({
        state: 'rejected',
        receipt: null,
        pendingSince: ist('2026-11-26T10:00:00'),
        rejectedAt: ist('2026-11-26T12:00:00'),
      }),
      online({ state: 'failed', receipt: null }),
      online({ state: 'initiated', receipt: null }),
    ]);
    expect(s.totals).toEqual({
      collected: { count: 0, amountMinor: 0n },
      subjectToRealisation: { count: 0, amountMinor: 0n },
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
      receipt: { issueDate: DAY, cancelledOn: '2026-11-28' as LocalDate },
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
      receipt: { issueDate: '2026-11-20' as LocalDate, cancelledOn: DAY },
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
    const p = fact({ state: 'reversed', receipt: { issueDate: DAY, cancelledOn: DAY } });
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
      payments: [fact({ state: 'success', receipt: { issueDate: DAY, cancelledOn: DAY } })],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
  });
});

describe('BR-MNY-06 the day is the property-local day', () => {
  it('OQ-173 / ADR-0015 E: a reversal or bounce falls on its stored posting day (the gate day), whatever the zone given', () => {
    const r = fact({ state: 'reversed', receipt: { issueDate: '2026-11-01' as LocalDate, cancelledOn: DAY } });
    for (const timeZone of [IST, 'UTC', 'America/Los_Angeles', 'Pacific/Kiritimati']) {
      const s = summariseDailyCollections({ date: DAY, timeZone, payments: [r] });
      expect(s.ok && s.value.reversals.map((l) => l.paymentId), timeZone).toEqual([r.paymentId]);
      const next = summariseDailyCollections({ date: '2026-11-28' as LocalDate, timeZone, payments: [r] });
      expect(next.ok && next.value.reversals, timeZone).toEqual([]);
    }
  });

  it("OQ-169 / BR-MNY-06: pending at the day's end: recorded at 00:00:00 or 23:59:59 IST or the day before and still waiting; 00:00:00 IST the next day is not", () => {
    const s = run([
      waitingSince(ist('2026-11-27T00:00:00')),
      waitingSince(ist('2026-11-27T23:59:59')),
      waitingSince(new Date('2026-11-26T18:29:59Z')),
      waitingSince(new Date('2026-11-27T18:30:00Z')),
    ]);
    expect(s.totals.pending.count).toBe(3);
  });

  it('BR-MNY-06: another time zone moves the boundary (UTC property)', () => {
    const facts = [waitingSince(ist('2026-11-27T02:00:00')), waitingSince(ist('2026-11-28T02:00:00'))];
    const utc = summariseDailyCollections({ date: '2026-11-26' as LocalDate, timeZone: 'UTC', payments: facts });
    expect(utc.ok && utc.value.totals.pending.count).toBe(1);
    expect(run(facts, '2026-11-26' as LocalDate).totals.pending.count).toBe(0);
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
      fact({ mode: 'cheque', state: 'bounced', receipt: { issueDate: DAY, cancelledOn: DAY } }),
      waitingSince(ist('2026-11-27T09:00:00')),
    ];
    expect(run([...payments].reverse())).toEqual(run(payments));
  });
});

describe('OQ-167 a cheque counts on its received day, subject to realisation', () => {
  it('OQ-167: a cheque received on the day is inside collected and shown again as subject to realisation, in every row', () => {
    const chq = fact({ mode: 'cheque', state: 'received', recordedBy: B, amountMinor: 75_000n });
    const payments = [chq, fact({ amountMinor: 10_000n }), online({ amountMinor: 5_000n })];
    const s = run(payments);
    expect(s.totals.collected).toEqual({ count: 3, amountMinor: 90_000n });
    expect(s.totals.subjectToRealisation).toEqual({ count: 1, amountMinor: 75_000n });
    expect(modeOf(s, 'cheque').subjectToRealisation).toEqual({ count: 1, amountMinor: 75_000n });
    expect(modeOf(s, 'cash').subjectToRealisation).toEqual(ZERO);
    expect(
      s.byCollector.find((c) => c.collector.kind === 'staff' && c.collector.userId === B)!.subjectToRealisation,
    ).toEqual({ count: 1, amountMinor: 75_000n });
    expect(s.cells.find((c) => c.mode === 'cheque')!.subjectToRealisation).toEqual({ count: 1, amountMinor: 75_000n });
    // netMinor is unchanged by the figure: it is a part of collected, not an addition to it.
    expect(s.totals.netMinor).toBe(90_000n);
    expectConsistent(s, payments);
  });

  it('OQ-167: the received day keeps the cheque whatever happens later (deposited, cleared, bounced); the bounce is a negative line of its own day', () => {
    for (const state of ['received', 'deposited', 'cleared'] as const) {
      const s = run([fact({ mode: 'cheque', state })]);
      expect(s.totals.subjectToRealisation.count, state).toBe(1);
    }
    const bounced = fact({
      mode: 'cheque',
      state: 'bounced',
      receipt: { issueDate: DAY, cancelledOn: '2026-11-29' as LocalDate },
    });
    const received = run([bounced]);
    expect(received.totals.subjectToRealisation).toEqual({ count: 1, amountMinor: 100_000n });
    expect(received.totals.reversed).toEqual(ZERO);
    const bounceDay = run([bounced], '2026-11-29' as LocalDate);
    expect(bounceDay.totals.collected).toEqual(ZERO);
    expect(bounceDay.totals.subjectToRealisation).toEqual(ZERO);
    expect(bounceDay.reversals.map((l) => [l.cause, l.amountMinor])).toEqual([['cheque_bounced', -100_000n]]);
  });

  it('OQ-167: collected less the figure subject to realisation is what the other modes collected (the part that is compared with the ledger)', () => {
    const payments = [
      fact({ mode: 'cheque', state: 'received', amountMinor: 70_000n }),
      fact({ mode: 'cash', amountMinor: 1_000n }),
      fact({ mode: 'upi', amountMinor: 2_000n }),
      online({ amountMinor: 4_000n }),
    ];
    const s = run(payments);
    expect(s.totals.collected.amountMinor - s.totals.subjectToRealisation.amountMinor).toBe(7_000n);
  });
});

describe('OQ-168 front desk sees its own collections only', () => {
  it("OQ-168: with a collector given, only that staff member's rows count: no other collector, no gateway, no other's pending or reversal line", () => {
    const payments = [
      fact({ recordedBy: A, amountMinor: 1_000n }),
      fact({ recordedBy: A, mode: 'upi', amountMinor: 2_000n }),
      fact({ recordedBy: B, amountMinor: 4_000n }),
      online({ amountMinor: 8_000n }),
      online({ recordedBy: A, amountMinor: 16_000n }),
      fact({ recordedBy: null, amountMinor: 32_000n }),
      waitingSince(ist('2026-11-27T09:00:00'), { recordedBy: B, amountMinor: 64_000n }),
      waitingSince(ist('2026-11-27T09:00:00'), { recordedBy: A, amountMinor: 128_000n }),
      fact({ recordedBy: B, state: 'reversed', receipt: { issueDate: '2026-11-20' as LocalDate, cancelledOn: DAY } }),
      fact({
        recordedBy: A,
        state: 'reversed',
        amountMinor: 256n,
        receipt: { issueDate: '2026-11-20' as LocalDate, cancelledOn: DAY },
      }),
    ];
    const r = summariseDailyCollections({ date: DAY, timeZone: IST, payments, collector: A });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const s = r.value;
    expect(s.byCollector.map((c) => c.collector)).toEqual([staff(A)]);
    expect(s.cells.every((c) => c.collector.kind === 'staff' && c.collector.userId === A)).toBe(true);
    expect(s.totals.collected).toEqual({ count: 2, amountMinor: 3_000n });
    expect(s.totals.pending).toEqual({ count: 1, amountMinor: 128_000n });
    expect(s.totals.reversed).toEqual({ count: 1, amountMinor: -256n });
    expect(s.pendingLines.map((l) => l.collector)).toEqual([staff(A)]);
    expect(s.reversals.map((l) => l.collector)).toEqual([staff(A)]);
    expect(s.byMode.map((m) => m.mode)).toEqual([...COLLECTION_MODES]);
  });
});

describe('OQ-169 the pending list is as at the end of the day', () => {
  const since = ist('2026-11-25T11:00:00');

  it("OQ-169: a payment recorded on an earlier day and still waiting at this day's end is listed on every day until decided", () => {
    const w = waitingSince(since);
    for (const d of ['2026-11-25', '2026-11-26', '2026-11-27'] as LocalDate[])
      expect(
        run([w], d).pendingLines.map((l) => l.paymentId),
        d,
      ).toEqual([w.paymentId]);
    expect(run([w], '2026-11-24' as LocalDate).pendingLines).toEqual([]);
  });

  it('OQ-169: confirmed later, it stays pending on the earlier days and is collected (not pending) from its posting day', () => {
    const confirmed = fact({ pendingSince: since, receipt: { issueDate: DAY, cancelledOn: null } });
    expect(run([confirmed], '2026-11-26' as LocalDate).totals.pending.count).toBe(1);
    expect(run([confirmed], '2026-11-26' as LocalDate).totals.collected.count).toBe(0);
    const onDay = run([confirmed]);
    expect(onDay.totals.pending.count).toBe(0);
    expect(onDay.totals.collected.count).toBe(1);
    expect(run([confirmed], '2026-11-28' as LocalDate).totals.pending.count).toBe(0);
  });

  it('OQ-169: rejected later, it stays pending on the earlier days and is gone from the rejection day', () => {
    const rejected = fact({
      state: 'rejected',
      receipt: null,
      pendingSince: since,
      rejectedAt: ist('2026-11-27T23:59:59'),
    });
    expect(run([rejected], '2026-11-26' as LocalDate).totals.pending.count).toBe(1);
    expect(run([rejected]).totals.pending.count).toBe(0);
  });

  it('OQ-169: a past day is reproducible: its sheet is the same before and after the later decision', () => {
    const before = waitingSince(since, { paymentId: '0196f4e0-7777-7fff-8aaa-00000000c0de' });
    const confirmed = { ...before, state: 'success' as const, receipt: { issueDate: DAY, cancelledOn: null } };
    const rejected = { ...before, state: 'rejected' as const, rejectedAt: ist('2026-11-27T09:00:00') };
    const d = '2026-11-26' as LocalDate;
    expect(run([confirmed], d)).toEqual(run([before], d));
    expect(run([rejected], d)).toEqual(run([before], d));
  });

  it('OQ-169: an inconsistent history is refused: waiting without a start, rejected with a receipt', () => {
    for (const p of [
      fact({ state: 'pending_confirmation', receipt: null, pendingSince: null }),
      fact({ state: 'pending_confirmation', pendingSince: since }),
      fact({ state: 'success', pendingSince: since, rejectedAt: ist('2026-11-26T09:00:00') }),
      fact({ state: 'rejected', receipt: null, pendingSince: null, rejectedAt: ist('2026-11-26T09:00:00') }),
    ]) {
      const r = summariseDailyCollections({ date: DAY, timeZone: IST, payments: [p] });
      expect(r.ok, JSON.stringify({ state: p.state, since: p.pendingSince, rejectedAt: p.rejectedAt })).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
    }
  });
});

describe('PAY-10 limits and refusals (architect m5, m7)', () => {
  it('m5: an unknown mode is refused (VALIDATION_FAILED), never guessed into a bucket', () => {
    const r = summariseDailyCollections({
      date: DAY,
      timeZone: IST,
      payments: [fact({ mode: 'barter' as unknown as CollectionPaymentFact['mode'] })],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
  });

  it(`m7: at most MAX_COLLECTION_LINES (${MAX_COLLECTION_LINES}) reversal lines and pending lines each; one more is COLLECTION_LINES_LIMIT`, () => {
    expect(MAX_COLLECTION_LINES).toBe(1000);
    const pend = (n: number) => Array.from({ length: n }, () => waitingSince(ist('2026-11-27T09:00:00')));
    const rev = (n: number) =>
      Array.from({ length: n }, () =>
        fact({ state: 'reversed', receipt: { issueDate: '2026-11-01' as LocalDate, cancelledOn: DAY } }),
      );
    expect(summariseDailyCollections({ date: DAY, timeZone: IST, payments: pend(MAX_COLLECTION_LINES) }).ok).toBe(true);
    expect(summariseDailyCollections({ date: DAY, timeZone: IST, payments: rev(MAX_COLLECTION_LINES) }).ok).toBe(true);
    for (const payments of [pend(MAX_COLLECTION_LINES + 1), rev(MAX_COLLECTION_LINES + 1)]) {
      const r = summariseDailyCollections({ date: DAY, timeZone: IST, payments });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('COLLECTION_LINES_LIMIT');
    }
  });
});
