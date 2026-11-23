import { divideHalfUp, domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';

/**
 * m4: the one definition of a per-area amount (BIL-02 fee-plan lines and BR-MNY-02 invoice lines both use it). Area is
 * integer hundredths of the unit of measure; the amount is paise per unit, multiplied by the area, rounded half-up to the
 * paisa. A negative rate or area is refused; an amount above 2^53-1 paise is AMOUNT_OUT_OF_RANGE at the line (BR-MNY-01).
 */
export type AreaUom = 'sqft' | 'sqm';

const MAX_PAISE = 9_007_199_254_740_991n;

export function perAreaAmount(ratePerUnitMinor: bigint, areaX100: bigint): Result<bigint, DomainError> {
  if (ratePerUnitMinor < 0n)
    return err(
      domainError('VALIDATION_FAILED', 'Validation failed', [{ field: 'rate', message: 'must not be negative' }]),
    );
  if (areaX100 < 0n)
    return err(
      domainError('VALIDATION_FAILED', 'Validation failed', [{ field: 'area', message: 'must not be negative' }]),
    );
  const amount = divideHalfUp(ratePerUnitMinor * areaX100, 100n);
  if (amount > MAX_PAISE)
    return err(
      domainError('AMOUNT_OUT_OF_RANGE', 'The amount is beyond the largest accepted value (BR-MNY-01)', [
        { field: 'amount' },
      ]),
    );
  return ok(amount);
}
