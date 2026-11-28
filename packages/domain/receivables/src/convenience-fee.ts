import { divideHalfUp, domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { ReceivablesErrorCodes } from './errors';

/**
 * I5 slice 9 (PAY-09, OQ-08, BR-MNY-01, BR-MNY-02, Q-12): the convenience fee of an online payment. Per property and per online
 * payment method the fee is absorbed by the property (the default: the payer pays the chosen amount, nothing changes) or passed to
 * the payer as a fixed amount and/or a percentage of the chosen amount (basis points, rounded half-up to the paisa). OQ-08: the
 * order amount is the chosen amount plus the payer-borne fee, the fee recorded as its own line; it is never allocated to an
 * invoice and never becomes advance. Pure: no clock, no I/O; money is bigint paise and a JavaScript number is refused.
 *
 * TAX (owner ruling R2, 2026-11-29, DEFERRED): the fee is gross. No tax is computed and no tax column exists, because OQ-08 leaves
 * the tax treatment of the fee open ("PAY-09 stays behind its feature flag until tax treatment is confirmed"). The flag
 * `pay.convenience_fee` is therefore off by default (R1, migration 0083) and the fee cannot go live until the owner confirms the
 * tax treatment (open OQ and launch item proposed in the slice 9 fix report).
 */

/** The online methods hosted checkout offers (PAY-01) that a fee can differ by. */
export const CONVENIENCE_FEE_METHODS = ['upi', 'card', 'netbanking', 'wallet'] as const;
export type ConvenienceFeeMethod = (typeof CONVENIENCE_FEE_METHODS)[number];

export const isConvenienceFeeMethod = (v: unknown): v is ConvenienceFeeMethod =>
  typeof v === 'string' && (CONVENIENCE_FEE_METHODS as readonly string[]).includes(v);

/** Who bears the fee: the property (absorbed) or the payer (added to the order). */
export type ConvenienceFeeBearer = 'property' | 'payer';

export interface ConvenienceFeeRule {
  readonly bearer: ConvenienceFeeBearer;
  /** A fixed part, paise. */
  readonly fixedMinor: bigint;
  /** A percentage of the chosen amount in basis points (1 bp = 0.01%), 0 to 10,000. */
  readonly percentBp: number;
}

export type ConvenienceFees = Readonly<Record<ConvenienceFeeMethod, ConvenienceFeeRule>>;

const ABSORBED: ConvenienceFeeRule = Object.freeze({ bearer: 'property', fixedMinor: 0n, percentBp: 0 });

/** PAY-09: every method absorbed until the property changes one (CLAUDE.md section 1.12: a stored setting with this default). */
export const DEFAULT_CONVENIENCE_FEES: ConvenienceFees = Object.freeze({
  upi: ABSORBED,
  card: ABSORBED,
  netbanking: ABSORBED,
  wallet: ABSORBED,
});

/** 100%: the largest percentage a rule accepts. */
export const MAX_CONVENIENCE_FEE_BP = 10_000;
const MAX_MINOR = 9_007_199_254_740_991n;

const invalid = (field: string, message: string): DomainError =>
  domainError('VALIDATION_FAILED', 'Validation failed', [{ field, message }]);

/** True when any method passes its fee to the payer. */
export function payerBearsAnyFee(fees: ConvenienceFees): boolean {
  return CONVENIENCE_FEE_METHODS.some((m) => fees[m].bearer === 'payer');
}

/**
 * PAY-09 / BR-MNY-02: the payer's fee on a chosen amount: zero when absorbed, else the fixed part plus the percentage rounded
 * half-up. BR-MNY-01: the amount plus the fee must stay within 2^53-1 paise (AMOUNT_OUT_OF_RANGE).
 */
export function convenienceFeeOf(amountMinor: bigint, rule: ConvenienceFeeRule): Result<bigint, DomainError> {
  if (typeof amountMinor !== 'bigint') throw new TypeError('amountMinor must be a bigint of paise (BR-MNY-01)');
  if (amountMinor < 1n || amountMinor > MAX_MINOR)
    return err(invalid('amountMinor', 'must be a positive whole number of paise up to 2^53-1'));
  if (rule.bearer !== 'payer') return ok(0n);
  const fee = rule.fixedMinor + divideHalfUp(amountMinor * BigInt(rule.percentBp), 10_000n);
  if (amountMinor + fee > MAX_MINOR)
    return err(
      domainError(
        ReceivablesErrorCodes.AMOUNT_OUT_OF_RANGE,
        'The amount is beyond the largest accepted value (BR-MNY-01)',
        [{ field: 'amountMinor', message: 'the amount with its convenience fee must not exceed 2^53-1 paise' }],
      ),
    );
  return ok(fee);
}

/** OQ-08: the order of an online payment: the chosen amount, the fee as its own line, and their sum. */
export interface OrderWithConvenienceFee {
  readonly amountMinor: bigint;
  readonly convenienceFeeMinor: bigint;
  readonly orderAmountMinor: bigint;
  readonly method: ConvenienceFeeMethod | null;
}

/**
 * OQ-08 / PAY-09: the order amount of a chosen amount paid by a method. When any method passes a fee to the payer the method must
 * be named (the fee differs by method); with every method absorbed none is needed and the order is the chosen amount.
 */
export function orderWithConvenienceFee(
  amountMinor: bigint,
  fees: ConvenienceFees,
  method: ConvenienceFeeMethod | null,
): Result<OrderWithConvenienceFee, DomainError> {
  if (method !== null && !isConvenienceFeeMethod(method))
    return err(invalid('method', `must be one of ${CONVENIENCE_FEE_METHODS.join(', ')}`));
  if (method === null) {
    if (payerBearsAnyFee(fees))
      return err(
        invalid('method', 'name the payment method: this property passes a convenience fee to the payer (PAY-09)'),
      );
    const checked = convenienceFeeOf(amountMinor, ABSORBED);
    if (!checked.ok) return checked;
    return ok({ amountMinor, convenienceFeeMinor: 0n, orderAmountMinor: amountMinor, method: null });
  }
  const fee = convenienceFeeOf(amountMinor, fees[method]);
  if (!fee.ok) return fee;
  return ok({ amountMinor, convenienceFeeMinor: fee.value, orderAmountMinor: amountMinor + fee.value, method });
}

const isPaise = (v: unknown): v is bigint => typeof v === 'bigint' && v >= 0n && v <= MAX_MINOR;
const isBp = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= MAX_CONVENIENCE_FEE_BP;

/**
 * PAY-09: merges a patch of rules by method into the current rules and validates each rule it names (VALIDATION_FAILED naming
 * the field: an unknown method, bearer, a fixed amount that is not whole paise within 2^53-1, a percentage outside 0 to 10,000 bp).
 */
export function mergeConvenienceFees(
  current: ConvenienceFees,
  patch: Readonly<Record<string, unknown>>,
): Result<ConvenienceFees, DomainError> {
  const next: Record<ConvenienceFeeMethod, ConvenienceFeeRule> = { ...current };
  for (const [method, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (!isConvenienceFeeMethod(method))
      return err(invalid(method, `is not a payment method; use ${CONVENIENCE_FEE_METHODS.join(', ')}`));
    if (typeof value !== 'object' || value === null || Array.isArray(value))
      return err(invalid(method, 'must be a rule with bearer, fixedMinor and percentBp'));
    const rule = value as Record<string, unknown>;
    if (rule.bearer !== 'property' && rule.bearer !== 'payer')
      return err(invalid(`${method}.bearer`, 'must be property or payer'));
    if (!isPaise(rule.fixedMinor))
      return err(invalid(`${method}.fixedMinor`, 'must be a whole number of paise from 0 to 2^53-1'));
    if (!isBp(rule.percentBp))
      return err(invalid(`${method}.percentBp`, 'must be a whole number of basis points from 0 to 10000'));
    next[method] = { bearer: rule.bearer, fixedMinor: rule.fixedMinor, percentBp: rule.percentBp };
  }
  return ok(next);
}

/**
 * I5 slice 9 fix (coordinator default C1, 2026-11-29): the review a capture needs when its payer bore a fee computed for one method
 * and the gateway reports another (or a method outside the four, such as EMI or pay later). The capture still posts as usual and
 * the fee is never rewritten; only `method_mismatch` is recorded for review and alerted. No review without a fee method or without
 * a reported method.
 */
export function captureMethodReview(
  feeMethod: ConvenienceFeeMethod | null,
  capturedMethod: string | null,
): 'method_mismatch' | null {
  if (feeMethod === null || capturedMethod === null) return null;
  return capturedMethod === feeMethod ? null : 'method_mismatch';
}
