import { describe, expect, it } from 'vitest';
import { partialReservationRelease, refundLotReapplication } from './index';

/**
 * I6 slice 5 fix pass, domain receivables (OQ-210, OQ-217, BR-BIL-05, BR-MNY-04; OQ-264, BR-BKG-05). Pure; bigint paise.
 *
 * F1: a payment reversed after its booking was refunded reopens the booking invoice; the unspent remainder of that invoice's
 * `booking_refund` lot is applied to it first (never more than the invoice still owes); what the lot can no longer cover (spent on
 * other invoices meanwhile) stays a debt on the invoice and is alerted.
 *
 * F3: a confirmed booking whose charge was `not_postable` keeps its money reserved; its cancellation releases only the BR-BKG-05
 * refund amount as ordinary credit and the rest stays reserved for the OQ-264 staff exit. Every live reservation is released and
 * the kept amount is reserved again from the oldest reservation first (append-only rows).
 */
const reapply = (remaining: bigint, total: bigint, paid: bigint) => {
  const r = refundLotReapplication({ lotRemainingMinor: remaining, invoiceTotalMinor: total, invoicePaidMinor: paid });
  if (!r.ok) throw new Error(r.error.code);
  return [r.value.appliedMinor, r.value.debtMinor];
};

describe('OQ-217 / OQ-210 (F1) the refund lot settles the invoice a reversal reopened', () => {
  it('OQ-217: an unspent lot of the whole refund settles the reopened invoice in full; no debt', () => {
    expect(reapply(677_000n, 677_000n, 0n)).toEqual([677_000n, 0n]);
  });

  it('OQ-217: a lot larger than what the invoice owes applies only the open balance (the rest stays free credit)', () => {
    expect(reapply(677_000n, 677_000n, 400_000n)).toEqual([277_000n, 0n]);
  });

  it('OQ-217: a lot partly spent meanwhile applies its remainder; the rest of the open balance is a debt', () => {
    expect(reapply(118_000n, 677_000n, 0n)).toEqual([118_000n, 559_000n]);
  });

  it('OQ-217: a lot already spent applies nothing; the whole open balance is a debt', () => {
    expect(reapply(0n, 588_500n, 0n)).toEqual([0n, 588_500n]);
  });

  it('OQ-217: an invoice the reversal left paid owes nothing: nothing applied, no debt', () => {
    expect(reapply(500_000n, 677_000n, 677_000n)).toEqual([0n, 0n]);
  });

  it('BR-MNY-01: negative amounts and a paid amount above the total are refused', () => {
    for (const [remaining, total, paid] of [
      [-1n, 10n, 0n],
      [1n, -1n, 0n],
      [1n, 10n, -1n],
      [1n, 10n, 11n],
    ] as const) {
      const r = refundLotReapplication({
        lotRemainingMinor: remaining,
        invoiceTotalMinor: total,
        invoicePaidMinor: paid,
      });
      expect(r.ok).toBe(false);
    }
  });
});

const R1 = '0195f3a0-0000-7000-8000-0000000016a1';
const R2 = '0195f3a0-0000-7000-8000-0000000016a2';

describe('BR-BKG-05 / OQ-264 (F3) a not_postable charge releases only the refund', () => {
  it('BR-BKG-05: a 0% tier cancellation releases the deposit only; fee and tax stay reserved (re-reserved from the same lot)', () => {
    const r = partialReservationRelease([{ id: R1, amountMinor: 677_000n }], 500_000n);
    expect(r.ok && r.value).toEqual({
      releaseIds: [R1],
      releasedMinor: 500_000n,
      keptMinor: 177_000n,
      rereserve: [{ fromId: R1, amountMinor: 177_000n }],
    });
  });

  it('BR-BKG-05: the kept amount is reserved again from the oldest reservation first', () => {
    const r = partialReservationRelease(
      [
        { id: R1, amountMinor: 100_000n },
        { id: R2, amountMinor: 577_000n },
      ],
      588_500n,
    );
    expect(r.ok && r.value).toEqual({
      releaseIds: [R1, R2],
      releasedMinor: 588_500n,
      keptMinor: 88_500n,
      rereserve: [{ fromId: R1, amountMinor: 88_500n }],
    });
    const deep = partialReservationRelease(
      [
        { id: R1, amountMinor: 100_000n },
        { id: R2, amountMinor: 577_000n },
      ],
      500_000n,
    );
    expect(deep.ok && deep.value.rereserve).toEqual([
      { fromId: R1, amountMinor: 100_000n },
      { fromId: R2, amountMinor: 77_000n },
    ]);
  });

  it('BR-BKG-05: a refund of the whole reservation (or more) releases everything and keeps nothing', () => {
    for (const refund of [677_000n, 700_000n]) {
      const r = partialReservationRelease([{ id: R1, amountMinor: 677_000n }], refund);
      expect(r.ok && r.value).toEqual({ releaseIds: [R1], releasedMinor: 677_000n, keptMinor: 0n, rereserve: [] });
    }
  });

  it('BR-BKG-05: a zero refund releases nothing; nothing reserved releases nothing', () => {
    expect(partialReservationRelease([{ id: R1, amountMinor: 677_000n }], 0n)).toEqual({
      ok: true,
      value: { releaseIds: [], releasedMinor: 0n, keptMinor: 677_000n, rereserve: [] },
    });
    expect(partialReservationRelease([], 500_000n)).toEqual({
      ok: true,
      value: { releaseIds: [], releasedMinor: 0n, keptMinor: 0n, rereserve: [] },
    });
  });

  it('BR-MNY-01: a negative refund or a reservation of 0 or less is refused', () => {
    expect(partialReservationRelease([{ id: R1, amountMinor: 1n }], -1n).ok).toBe(false);
    expect(partialReservationRelease([{ id: R1, amountMinor: 0n }], 1n).ok).toBe(false);
  });
});
