import { divideHalfUp, domainError, err, isUuid, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { BookingErrorCodes, Issues } from './errors';
import type { Weekday } from './time';

/** AMN-04: free, fee per slot, per hour (prorated to the slot length) or per head (times the head count). */
export type PriceBasis = 'free' | 'per_slot' | 'per_hour' | 'per_head';
export const PRICE_BASES: readonly PriceBasis[] = ['free', 'per_slot', 'per_hour', 'per_head'];

export interface PeakRate {
  readonly weekdays: readonly Weekday[];
  /** Local window: a slot that starts at or after `fromMinute` and before `toMinute` is peak. */
  readonly fromMinute: number;
  readonly toMinute: number;
  readonly amountMinor: bigint;
}

/** Integer paise throughout (BR-MNY-01). Weekend and peak rates are optional separate rates. */
export interface PriceTable {
  readonly basis: PriceBasis;
  readonly standardMinor: bigint;
  readonly peak: PeakRate | null;
  readonly weekendMinor: bigint | null;
  readonly depositMinor: bigint;
  readonly currency: string;
  /**
   * AMN-04 / OQ-208: the receivables charge head the fee is taxed under (a cross-context UUID, no foreign key). Null for a
   * free rule; absent on a table written before I6. The deposit is an untaxed line and never needs a head (OQ-11).
   */
  readonly chargeHeadId?: string | null;
}

export type RateKind = 'standard' | 'peak' | 'weekend';

/** Upper bound for any stored amount: 10 million rupees. */
export const MAX_AMOUNT_MINOR = 1_000_000_000n;

export function defaultPriceTable(): PriceTable {
  return {
    basis: 'free',
    standardMinor: 0n,
    peak: null,
    weekendMinor: null,
    depositMinor: 0n,
    currency: 'INR',
    chargeHeadId: null,
  };
}

const amountOk = (v: bigint) => v >= 0n && v <= MAX_AMOUNT_MINOR;

export function validatePriceTable(t: PriceTable): Result<PriceTable, DomainError> {
  const issues = new Issues();
  if (!PRICE_BASES.includes(t.basis)) issues.add('basis', 'must be free, per_slot, per_hour or per_head');
  if (t.currency !== 'INR') issues.add('currency', 'only INR is supported in this release');
  if (!amountOk(t.depositMinor)) issues.add('deposit', 'must be between 0 and 1000000000 paise');
  const head = t.chargeHeadId ?? null;
  if (head !== null && !isUuid(head)) issues.add('chargeHeadId', 'must be a UUID');
  if (t.basis === 'free') {
    if (head !== null && isUuid(head)) issues.add('chargeHeadId', 'a free amenity has no charge head');
    if (t.standardMinor !== 0n) issues.add('standard', 'a free amenity has no rate');
    if (t.weekendMinor !== null && t.weekendMinor !== 0n) issues.add('weekend', 'a free amenity has no rate');
    if (t.peak !== null) issues.add('peak', 'a free amenity has no peak rate');
  } else {
    if (t.standardMinor <= 0n || !amountOk(t.standardMinor))
      issues.add('standard', 'a paid amenity needs a rate above zero');
    if (t.weekendMinor !== null && !amountOk(t.weekendMinor))
      issues.add('weekend', 'must be between 0 and 1000000000 paise');
    if (t.peak) {
      const p = t.peak;
      const days = new Set(p.weekdays);
      if (p.weekdays.length < 1 || days.size !== p.weekdays.length || p.weekdays.some((d) => d < 1 || d > 7))
        issues.add('peak.weekdays', 'needs one or more distinct weekdays (1 to 7)');
      if (
        !Number.isInteger(p.fromMinute) ||
        !Number.isInteger(p.toMinute) ||
        p.fromMinute < 0 ||
        p.toMinute > 1440 ||
        p.fromMinute >= p.toMinute
      )
        issues.add('peak.window', 'must start before it ends inside the day');
      if (!amountOk(p.amountMinor)) issues.add('peak.amount', 'must be between 0 and 1000000000 paise');
    }
  }
  return issues.result({ ...t, peak: t.peak ? { ...t.peak, weekdays: [...t.peak.weekdays] } : null });
}

/**
 * AMN-04 / OQ-208: a paid rule (any basis but free, so a rate above zero) names the charge head its fee is taxed under;
 * without one it is refused with CHARGE_HEAD_REQUIRED (422). A free rule needs none, whatever its deposit (OQ-11). Run
 * after validatePriceTable, so field problems are reported first.
 */
export function requireChargeHeadForPaidRule(t: PriceTable): Result<PriceTable, DomainError> {
  if (t.basis !== 'free' && (t.chargeHeadId ?? null) === null)
    return err(
      domainError(
        BookingErrorCodes.CHARGE_HEAD_REQUIRED,
        'A paid price rule needs the charge head its fee is taxed under (OQ-208)',
        [{ field: 'chargeHeadId', message: 'is required for a paid rule' }],
      ),
    );
  return ok(t);
}

/** The rate a slot is charged at: peak window first, then weekend (Saturday and Sunday), otherwise standard. */
export function selectRate(
  t: PriceTable,
  slot: { readonly weekday: Weekday; readonly minuteOfDay: number },
): { kind: RateKind; amountMinor: bigint } {
  const p = t.peak;
  if (p && p.weekdays.includes(slot.weekday) && slot.minuteOfDay >= p.fromMinute && slot.minuteOfDay < p.toMinute) {
    return { kind: 'peak', amountMinor: p.amountMinor };
  }
  if ((slot.weekday === 6 || slot.weekday === 7) && t.weekendMinor !== null) {
    return { kind: 'weekend', amountMinor: t.weekendMinor };
  }
  return { kind: 'standard', amountMinor: t.standardMinor };
}

/** Charge of one slot for `headCount` people at `rateMinor` (the rate chosen by selectRate). */
export function slotCharge(t: PriceTable, slotMinutes: number, headCount: number, rateMinor: bigint): bigint {
  switch (t.basis) {
    case 'free':
      return 0n;
    case 'per_slot':
      return rateMinor;
    case 'per_hour':
      return divideHalfUp(rateMinor * BigInt(slotMinutes), 60n);
    case 'per_head':
      return rateMinor * BigInt(headCount);
  }
}
