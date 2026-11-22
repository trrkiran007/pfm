import type { DomainError, Result } from '@propsquare/shared-kernel';
import { Issues, isInt } from './errors';

/** AMN-08: a refund percentage for cancelling at least `hoursBefore` hours before the start. */
export interface CancellationTier {
  readonly hoursBefore: number;
  readonly refundPercent: number;
}

export const MAX_TIERS = 10;

/** Default when an amenity is created: full refund 24 hours or more ahead, none after that. */
export const DEFAULT_CANCELLATION_TIERS: readonly CancellationTier[] = [
  { hoursBefore: 24, refundPercent: 100 },
  { hoursBefore: 0, refundPercent: 0 },
];

/** Tiers are returned from the most hours before start. A later cancellation never refunds more. */
export function validateCancellationTiers(tiers: readonly CancellationTier[]): Result<CancellationTier[], DomainError> {
  const issues = new Issues();
  if (tiers.length < 1 || tiers.length > MAX_TIERS) issues.add('tiers', `needs between 1 and ${MAX_TIERS} tiers`);
  tiers.forEach((t, i) => {
    if (!isInt(t.hoursBefore, 0, 8760)) issues.add(`tiers[${i}].hoursBefore`, 'must be 0 to 8760 hours');
    if (!isInt(t.refundPercent, 0, 100)) issues.add(`tiers[${i}].refundPercent`, 'must be 0 to 100');
  });
  if (!issues.failed) {
    const sorted = [...tiers].sort((a, b) => b.hoursBefore - a.hoursBefore);
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i]!.hoursBefore === sorted[i - 1]!.hoursBefore)
        issues.add('tiers', 'hours before start must be unique');
      if (sorted[i]!.refundPercent > sorted[i - 1]!.refundPercent)
        issues.add('tiers', 'the refund must not rise as the cancellation gets later');
    }
    return issues.result(sorted.map((t) => ({ ...t })));
  }
  return issues.result([]);
}

/** Refund percentage for a cancellation made `hoursBefore` hours before start (0 when no tier is reached). */
export function refundPercentFor(tiers: readonly CancellationTier[], hoursBefore: number): number {
  const reached = [...tiers].sort((a, b) => b.hoursBefore - a.hoursBefore).find((t) => hoursBefore >= t.hoursBefore);
  return reached ? reached.refundPercent : 0;
}
