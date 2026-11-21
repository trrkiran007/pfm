import { domainError, ErrorCodes, type DomainError } from './domain-error';
import { err, ok, type Result } from './result';

/**
 * Money in integer minor units (paise for INR). BR-MNY-01: no floating point anywhere.
 * Immutable; every operation returns a new value.
 */
export interface Money {
  readonly amountMinor: bigint;
  readonly currency: string;
}

const CURRENCY_RE = /^[A-Z]{3}$/;

export function money(amountMinor: bigint, currency: string): Money {
  if (typeof amountMinor !== 'bigint') throw new TypeError('amountMinor must be a bigint');
  if (!CURRENCY_RE.test(currency)) throw new TypeError(`invalid ISO 4217 currency: ${currency}`);
  return Object.freeze({ amountMinor, currency });
}

export const zero = (currency: string): Money => money(0n, currency);

/** Parse an integer minor-unit amount from an untrusted number/string (e.g. API input). */
export function moneyFromMinor(amount: number | string | bigint, currency: string): Result<Money, DomainError> {
  if (typeof amount === 'number' && !Number.isSafeInteger(amount)) {
    return err(domainError(ErrorCodes.VALIDATION_FAILED, 'Amount must be an integer number of minor units'));
  }
  if (typeof amount === 'string' && !/^-?\d+$/.test(amount)) {
    return err(domainError(ErrorCodes.VALIDATION_FAILED, 'Amount must be an integer number of minor units'));
  }
  if (!CURRENCY_RE.test(currency)) return err(domainError(ErrorCodes.VALIDATION_FAILED, 'Invalid currency'));
  return ok(money(BigInt(amount), currency));
}

function assertSameCurrency(a: Money, b: Money): void {
  if (a.currency !== b.currency) {
    throw new RangeError(`${ErrorCodes.CURRENCY_MISMATCH}: ${a.currency} vs ${b.currency}`);
  }
}

export const add = (a: Money, b: Money): Money => (
  assertSameCurrency(a, b),
  money(a.amountMinor + b.amountMinor, a.currency)
);
export const subtract = (a: Money, b: Money): Money => (
  assertSameCurrency(a, b),
  money(a.amountMinor - b.amountMinor, a.currency)
);
export const negate = (a: Money): Money => money(-a.amountMinor, a.currency);
export const isZero = (a: Money): boolean => a.amountMinor === 0n;
export const isNegative = (a: Money): boolean => a.amountMinor < 0n;
export const isPositive = (a: Money): boolean => a.amountMinor > 0n;
export const equals = (a: Money, b: Money): boolean => a.currency === b.currency && a.amountMinor === b.amountMinor;

/** -1, 0 or 1. Throws on currency mismatch. */
export function compare(a: Money, b: Money): -1 | 0 | 1 {
  assertSameCurrency(a, b);
  return a.amountMinor < b.amountMinor ? -1 : a.amountMinor > b.amountMinor ? 1 : 0;
}

export function sum(items: readonly Money[], currency: string): Money {
  return items.reduce((acc, m) => add(acc, m), zero(currency));
}

export const min = (a: Money, b: Money): Money => (compare(a, b) <= 0 ? a : b);
export const max = (a: Money, b: Money): Money => (compare(a, b) >= 0 ? a : b);

/**
 * Integer division rounded half-up, where "half-up" means half away from zero
 * (2.5 → 3, -2.5 → -3). This is the single rounding primitive for BR-MNY-02 (tax per line,
 * half-up to the paisa) and BR-BIL-07 (pro-rata). Denominator must be positive.
 */
export function divideHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new RangeError('denominator must be positive');
  const negative = numerator < 0n;
  const n = negative ? -numerator : numerator;
  const q = n / denominator;
  const r = n % denominator;
  const rounded = r * 2n >= denominator ? q + 1n : q;
  return negative ? -rounded : rounded;
}

/** amount × numerator / denominator, rounded half-up. E.g. pro-rata: cycle × occupiedDays / daysInCycle. */
export function multiplyRatio(a: Money, numerator: bigint, denominator: bigint): Money {
  if (numerator < 0n) throw new RangeError('numerator must be non-negative');
  return money(divideHalfUp(a.amountMinor * numerator, denominator), a.currency);
}

/**
 * Percentage expressed in basis points (1800 = 18.00%), rounded half-up to the minor unit.
 * Used for per-line tax (BR-MNY-02): tax = round_half_up(line × rateBp / 10000).
 */
export function percentOfBasisPoints(a: Money, basisPoints: bigint): Money {
  if (basisPoints < 0n) throw new RangeError('basis points must be non-negative');
  return multiplyRatio(a, basisPoints, 10_000n);
}

/**
 * Split an amount into parts proportional to integer weights with no paisa lost or created
 * (largest-remainder method, ties to the earliest part). Sum of parts always equals the input.
 */
export function allocateByWeights(a: Money, weights: readonly bigint[]): Money[] {
  if (weights.length === 0) throw new RangeError('at least one weight required');
  if (weights.some((w) => w < 0n)) throw new RangeError('weights must be non-negative');
  const total = weights.reduce((s, w) => s + w, 0n);
  if (total === 0n) throw new RangeError('weights must not all be zero');
  const negative = a.amountMinor < 0n;
  const amount = negative ? -a.amountMinor : a.amountMinor;
  const base = weights.map((w) => (amount * w) / total);
  const remainders = weights.map((w, i) => ({ i, r: (amount * w) % total }));
  let leftover = amount - base.reduce((s, x) => s + x, 0n);
  remainders.sort((x, y) => (y.r > x.r ? 1 : y.r < x.r ? -1 : x.i - y.i));
  for (const { i } of remainders) {
    if (leftover === 0n) break;
    base[i] = (base[i] ?? 0n) + 1n;
    leftover -= 1n;
  }
  return base.map((x) => money(negative ? -x : x, a.currency));
}

/** Serialise for transport: minor units as a decimal string (safe beyond 2^53). */
export const toMinorString = (a: Money): string => a.amountMinor.toString();
