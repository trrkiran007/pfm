import type { Booking, CancelInitiator } from './booking';
import { refundPercentFor } from './policy';

const HOUR_MS = 3_600_000;

/** I6 slice 5 (BR-BKG-05, OQ-209): the parts of a refund, integer paise (BR-MNY-01). */
export interface RefundSplit {
  readonly feeMinor: bigint;
  readonly taxMinor: bigint;
  readonly depositMinor: bigint;
}

/**
 * Why the refund is what it is: `unpaid` (a held booking has received no money, OQ-244), `tier` (the stored tiers, BR-BKG-05,
 * BR-BKG-08) or `full` (a property cancellation or closure, OQ-54 / AMN-09; a rejection, BKG-07; a booking never confirmed,
 * OQ-212; a pending booking undecided at its start, OQ-222).
 */
export type RefundBasis = 'unpaid' | 'tier' | 'full';

export interface BookingRefund extends RefundSplit {
  readonly totalMinor: bigint;
  /** The percent applied to the fee and to its tax (0 to 100). */
  readonly percent: number;
  readonly basis: RefundBasis;
}

export interface RefundInput {
  /** A cancellation (BKG-08) or a rejection (BKG-07, OQ-222). */
  readonly action: 'cancel' | 'reject';
  /** Who acted; `system` for the OQ-222 rejection at the start. */
  readonly initiator: CancelInitiator | 'system';
  /** The injected clock (never the real date). */
  readonly now: Date;
}

/** BR-MNY-02 rounding of a percentage of paise: half-up to the paisa. */
const percentOf = (minor: bigint, percent: number): bigint => (minor * BigInt(percent) + 50n) / 100n;

const ZERO: RefundSplit = { feeMinor: 0n, taxMinor: 0n, depositMinor: 0n };

/**
 * BR-BKG-05 / OQ-209 / OQ-210 / OQ-244 / OQ-212 / OQ-222 / OQ-54 / AMN-09 / BKG-07: the refund a cancellation or rejection of `b`
 * records, a pure function of the booking's snapshot (the stored tiers and charge, BR-BKG-08) and the injected clock.
 *
 * A paid booking (one with a charge snapshot): a held booking refunds 0 (no money was received, OQ-244); a booking still pending
 * approval refunds 100% (never confirmed: its reservation is released whole, OQ-212; a rejection, BKG-07; the OQ-222 rejection at
 * the start); a confirmed booking refunds 100% when the property cancels (OQ-54, AMN-09) and otherwise the fee at the tier percent
 * reached by the notice (half-up) plus the same percent of its tax (half-up, on its own, OQ-209); the deposit is always refunded in
 * full. The round-off line is never refunded, and the refund never exceeds the total paid: with a negative round-off the excess
 * comes off the fee part, then the tax part, then the deposit (slice 5 decision, proposed as OQ-268).
 *
 * A booking without a snapshot (free, or written before I6) keeps the I3 rule: tiers (or 100% for the property) on its fee and
 * tax, the deposit in full; a rejection refunds nothing.
 */
export function bookingRefund(b: Booking, input: RefundInput): BookingRefund {
  const c = b.charge ?? null;
  if (c === null) {
    if (input.action === 'reject') return { ...ZERO, totalMinor: 0n, percent: 0, basis: 'unpaid' };
    const percent =
      input.initiator === 'property'
        ? 100
        : refundPercentFor(b.cancellationTiers, (b.startsAt.getTime() - input.now.getTime()) / HOUR_MS);
    return withTotal(
      {
        feeMinor: percentOf(b.feeMinor, percent),
        taxMinor: percentOf(b.taxMinor, percent),
        depositMinor: b.depositMinor,
      },
      percent,
      input.initiator === 'property' ? 'full' : 'tier',
    );
  }
  if (b.status === 'held') return { ...ZERO, totalMinor: 0n, percent: 0, basis: 'unpaid' };
  const full = input.action === 'reject' || b.status === 'pending_approval' || input.initiator === 'property';
  const percent = full
    ? 100
    : refundPercentFor(b.cancellationTiers, (b.startsAt.getTime() - input.now.getTime()) / HOUR_MS);
  const parts = capAtPaid(
    {
      feeMinor: percentOf(c.feeMinor, percent),
      taxMinor: percentOf(c.taxMinor, percent),
      depositMinor: c.depositMinor,
    },
    c.totalMinor,
  );
  return withTotal(parts, percent, full ? 'full' : 'tier');
}

function withTotal(parts: RefundSplit, percent: number, basis: RefundBasis): BookingRefund {
  return { ...parts, totalMinor: parts.feeMinor + parts.taxMinor + parts.depositMinor, percent, basis };
}

/** Never refunds more than was paid: the excess over the total comes off the fee, then the tax, then the deposit. */
function capAtPaid(parts: RefundSplit, paidMinor: bigint): RefundSplit {
  let excess = parts.feeMinor + parts.taxMinor + parts.depositMinor - paidMinor;
  if (excess <= 0n) return parts;
  const take = (v: bigint): bigint => {
    const cut = excess < v ? excess : v;
    excess -= cut;
    return v - cut;
  };
  const feeMinor = take(parts.feeMinor);
  const taxMinor = take(parts.taxMinor);
  const depositMinor = take(parts.depositMinor);
  return { feeMinor, taxMinor, depositMinor };
}
