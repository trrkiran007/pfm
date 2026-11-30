import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import type { BookingMode } from './amenity';
import { BookingErrorCodes, Issues, validationError } from './errors';
import { selectRate, slotCharge, type PriceTable, type RateKind } from './pricing';
import type { CancellationTier } from './policy';
import type { Slot } from './slots';

/** What a quote needs from the amenity (BR-BKG-08 snapshot fields come from the same aggregate). */
export interface QuoteAmenity {
  readonly id: string;
  readonly mode: BookingMode;
  readonly capacity: number;
  readonly slotMinutes: number;
  readonly rulesText: string | null;
}

/** BKG-01: the requested starts must be grid starts, distinct, and consecutive (one booking, no gaps). */
export function selectSlots(grid: readonly Slot[], requested: readonly Date[]): Result<Slot[], DomainError> {
  if (requested.length === 0) return err(validationError([{ field: 'slots', message: 'select at least one slot' }]));
  const byStart = new Map(grid.map((s) => [s.startsAt.getTime(), s]));
  const picked: Slot[] = [];
  for (const at of requested) {
    const slot = byStart.get(at.getTime());
    if (!slot) return err(slotUnavailable(at, 'not a slot of this amenity'));
    if (picked.some((p) => p.startsAt.getTime() === slot.startsAt.getTime()))
      return err(slotUnavailable(at, 'selected twice'));
    picked.push(slot);
  }
  picked.sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  for (let i = 1; i < picked.length; i++) {
    if (picked[i]!.startsAt.getTime() !== picked[i - 1]!.blockedUntil.getTime())
      return err(slotUnavailable(picked[i]!.startsAt, 'slots must be consecutive'));
  }
  return ok(picked);
}

const slotUnavailable = (at: Date, reason: string): DomainError =>
  domainError(BookingErrorCodes.SLOT_UNAVAILABLE, 'The selected slot is not available', [
    { startsAt: at.toISOString(), reason },
  ]);

export interface QuoteLine {
  readonly code: 'fee' | 'tax' | 'deposit';
  readonly amountMinor: bigint;
  readonly description: string;
}

export interface SlotCharge {
  readonly startsAt: Date;
  readonly endsAt: Date;
  readonly rateKind: RateKind;
  readonly amountMinor: bigint;
}

export interface Quote {
  readonly amenityId: string;
  readonly currency: string;
  readonly headCount: number;
  readonly lines: readonly QuoteLine[];
  readonly slotCharges: readonly SlotCharge[];
  readonly feeMinor: bigint;
  /** Zero until charge heads and tax rates arrive with I4. */
  readonly taxMinor: bigint;
  readonly depositMinor: bigint;
  readonly totalMinor: bigint;
  readonly requiresPayment: boolean;
  readonly rulesText: string | null;
  readonly cancellationPolicy: readonly CancellationTier[];
  /**
   * Canonical text of everything the consumer accepts: prices, deposit, rules and policy. The application
   * hashes it into the termsHash that creation must echo back (BKG-02, 400 TERMS_NOT_ACCEPTED, 409 TERMS_CHANGED).
   */
  readonly canonicalTerms: string;
}

export interface QuoteInput {
  readonly amenity: QuoteAmenity;
  readonly prices: PriceTable;
  readonly policy: readonly CancellationTier[];
  readonly slots: readonly Slot[];
  readonly headCount: number;
  readonly zone: string;
}

/**
 * I6 slice 2 fix F9: the largest amount a quote states, in paise (the 10-digit decimal string of the documented money
 * pattern). A selection whose fee plus deposit, or whose priced total, is larger is 422 BOOKING_AMOUNT_TOO_LARGE.
 */
export const MAX_QUOTE_MINOR = 9_999_999_999n;

/** F9: the refusal of a selection whose amounts a quote cannot state. */
export const amountTooLarge = (): DomainError =>
  domainError(BookingErrorCodes.BOOKING_AMOUNT_TOO_LARGE, 'The selection costs more than one booking can state', [
    { field: 'total', message: `must be at most ${MAX_QUOTE_MINOR} paise` },
  ]);

/** BKG-02: the price breakdown of a selection. Pure; the same input always gives the same canonical terms. */
export function quoteBooking(input: QuoteInput): Result<Quote, DomainError> {
  const { amenity, prices, slots } = input;
  const issues = new Issues();
  if (slots.length === 0) issues.add('slots', 'select at least one slot');
  if (amenity.mode === 'exclusive' && input.headCount !== 1)
    issues.add('headCount', 'an exclusive amenity books one head');
  if (
    amenity.mode === 'shared' &&
    (!Number.isInteger(input.headCount) || input.headCount < 1 || input.headCount > amenity.capacity)
  )
    issues.add('headCount', `must be between 1 and the capacity of ${amenity.capacity}`);
  for (let i = 1; i < slots.length; i++) {
    if (slots[i]!.startsAt.getTime() !== slots[i - 1]!.blockedUntil.getTime())
      issues.add('slots', 'slots must be consecutive');
  }
  if (issues.failed) return issues.result(emptyQuote());

  const slotCharges: SlotCharge[] = slots.map((s) => {
    const rate = selectRate(prices, { weekday: s.weekday, minuteOfDay: s.minuteOfDay });
    return {
      startsAt: s.startsAt,
      endsAt: s.endsAt,
      rateKind: rate.kind,
      amountMinor: slotCharge(prices, amenity.slotMinutes, input.headCount, rate.amountMinor),
    };
  });
  const feeMinor = slotCharges.reduce((sum, c) => sum + c.amountMinor, 0n);
  const taxMinor = 0n;
  const depositMinor = prices.depositMinor;
  const totalMinor = feeMinor + taxMinor + depositMinor;
  // F9: every amount a quote states (each slot, the fee, the deposit) is at most the fee plus the deposit.
  if (totalMinor > MAX_QUOTE_MINOR) return err(amountTooLarge());
  const lines: QuoteLine[] = [
    { code: 'fee', amountMinor: feeMinor, description: 'Booking fee' },
    { code: 'tax', amountMinor: taxMinor, description: 'Tax' },
    { code: 'deposit', amountMinor: depositMinor, description: 'Refundable deposit' },
  ];
  const canonicalTerms = JSON.stringify(
    {
      v: 1,
      amenityId: amenity.id,
      mode: amenity.mode,
      headCount: input.headCount,
      currency: prices.currency,
      basis: prices.basis,
      standardMinor: prices.standardMinor,
      weekendMinor: prices.weekendMinor,
      peak: prices.peak,
      depositMinor,
      rulesText: amenity.rulesText,
      cancellation: input.policy,
      slots: slotCharges.map((c) => [c.startsAt.toISOString(), c.endsAt.toISOString(), c.amountMinor]),
      feeMinor,
      taxMinor,
      totalMinor,
    },
    (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
  );
  return ok({
    amenityId: amenity.id,
    currency: prices.currency,
    headCount: input.headCount,
    lines,
    slotCharges,
    feeMinor,
    taxMinor,
    depositMinor,
    totalMinor,
    requiresPayment: totalMinor > 0n,
    rulesText: amenity.rulesText,
    cancellationPolicy: input.policy.map((t) => ({ ...t })),
    canonicalTerms,
  });
}

const emptyQuote = (): Quote => ({
  amenityId: '',
  currency: 'INR',
  headCount: 0,
  lines: [],
  slotCharges: [],
  feeMinor: 0n,
  taxMinor: 0n,
  depositMinor: 0n,
  totalMinor: 0n,
  requiresPayment: false,
  rulesText: null,
  cancellationPolicy: [],
  canonicalTerms: '',
});
