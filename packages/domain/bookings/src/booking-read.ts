import type { PaymentOption } from './booking';

/**
 * I6 slice 10 fix (R37 / OQ-308, BR-BKG-03): what a paid booking's read says about the money that arrived for it, from the
 * booking's own saga rows (one per arrival, migration 0094): none yet is `pending`; an arrival that confirmed the booking or sent
 * it to approval is `placed`; arrivals that were all unplaced (the slot was gone or the booking closed) are `unplaced`, and that
 * money stays as account credit. No amounts. A free booking has no decision (null).
 */
export type PaymentDecision = 'pending' | 'placed' | 'unplaced';

export function paymentDecisionOf(
  paymentOption: PaymentOption | null | undefined,
  outcomes: readonly ('confirmed' | 'pending_approval' | 'unplaced')[],
): PaymentDecision | null {
  if (paymentOption == null) return null;
  if (outcomes.length === 0) return 'pending';
  return outcomes.some((o) => o !== 'unplaced') ? 'placed' : 'unplaced';
}

/**
 * I6 slice 10 fix (R38 / OQ-309, BKG-12, OQ-220): who decides a deposit: staff (`manual`, while `bkg.deposit_release` is on) or
 * the system's sweep in full after the end (`automatic`, while it is off).
 */
export type DepositReleaseMode = 'manual' | 'automatic';

export function depositReleaseMode(flagOn: boolean): DepositReleaseMode {
  return flagOn ? 'manual' : 'automatic';
}
