import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { DEFAULT_ONLINE_ORDER_VALIDITY_MINUTES, validOnlineOrderValidity } from './online-payment';

/**
 * Per-property payment settings (PAY-02, BR-PAY-05, BR-PAY-06, BR-PAY-07, OQ-05, OQ-08, OQ-103). Stored as data with the defaults
 * below (CLAUDE.md section 1.12); the defaults are what a property has until it changes one. Amounts are integer paise as bigint
 * (BR-MNY-01, review m2); the API converts at its seam.
 */
export interface PaymentSettings {
  /** PAY-02: a consumer may pay part of an open total. Off by default. */
  readonly partialPaymentsEnabled: boolean;
  /** PAY-02 / OQ-08: the smallest partial amount, paise. Null means no minimum is configured. */
  readonly partialMinimumMinor: bigint | null;
  /** BR-PAY-05 / OQ-05: invoices show as paid at receipt of a cheque, not only at clearance. Off by default. */
  readonly creditOnReceipt: boolean;
  /** BR-PAY-07: front-desk cash above this amount waits for an accountant. Default 2,000,000 paise (INR 20,000). */
  readonly frontDeskCashLimitMinor: bigint;
  /** BR-PAY-06: an offline payment dated further back than this needs approval. Default 30 days. */
  readonly backdateLimitDays: number;
  /** PAY-05 / OQ-103: the charge head of a bounce charge. Null with the amount null means no bounce charge. */
  readonly bounceChargeHeadId: string | null;
  /** PAY-05 / OQ-103: the fixed bounce charge, paise. */
  readonly bounceChargeMinor: bigint | null;
  /** OQ-150 / OQ-141: how long an online order stays payable before the sweep may fail it. Default 1440 minutes (24 hours). */
  readonly onlineOrderValidityMinutes: number;
}

export const DEFAULT_PAYMENT_SETTINGS: PaymentSettings = Object.freeze({
  partialPaymentsEnabled: false,
  partialMinimumMinor: null,
  creditOnReceipt: false,
  frontDeskCashLimitMinor: 2_000_000n,
  backdateLimitDays: 30,
  bounceChargeHeadId: null,
  bounceChargeMinor: null,
  onlineOrderValidityMinutes: DEFAULT_ONLINE_ORDER_VALIDITY_MINUTES,
});

/** The largest backdate window the settings accept (a year). */
export const MAX_BACKDATE_LIMIT_DAYS = 365;

const invalid = (field: string, message: string): DomainError =>
  domainError('VALIDATION_FAILED', 'Validation failed', [{ field, message }]);

/** The largest amount accepted anywhere in receivables (BR-MNY-01): 2^53-1 paise. */
const MAX_MINOR = 9_007_199_254_740_991n;

const isWhole = (v: unknown, min: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min;
const isPaise = (v: unknown, min: bigint): v is bigint => typeof v === 'bigint' && v >= min && v <= MAX_MINOR;

/**
 * Merges a patch into the current settings and validates every field of the result. A key whose value is undefined is not
 * named and keeps its stored value. Limits: see the tests (each refusal is VALIDATION_FAILED with the field named).
 */
export function mergePaymentSettings(
  current: PaymentSettings,
  patch: Partial<Record<keyof PaymentSettings, unknown>>,
): Result<PaymentSettings, DomainError> {
  const next = { ...current } as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) if (value !== undefined) next[key] = value;

  for (const flag of ['partialPaymentsEnabled', 'creditOnReceipt'] as const)
    if (typeof next[flag] !== 'boolean') return err(invalid(flag, 'must be true or false'));
  if (next.partialMinimumMinor !== null && !isPaise(next.partialMinimumMinor, 1n))
    return err(invalid('partialMinimumMinor', 'must be a whole number of paise of at least 1, or none'));
  if (!isPaise(next.frontDeskCashLimitMinor, 0n))
    return err(invalid('frontDeskCashLimitMinor', 'must be a whole number of paise, zero or more'));
  if (!isWhole(next.backdateLimitDays, 0) || (next.backdateLimitDays as number) > MAX_BACKDATE_LIMIT_DAYS)
    return err(invalid('backdateLimitDays', 'must be a whole number of days from 0 to 365'));

  const head = next.bounceChargeHeadId;
  const amount = next.bounceChargeMinor;
  if (head !== null && (typeof head !== 'string' || head.trim() === '' || head.length > 64))
    return err(invalid('bounceChargeHeadId', 'must be a charge head, or none'));
  if (amount !== null && !isPaise(amount, 1n))
    return err(invalid('bounceChargeMinor', 'must be a whole number of paise of at least 1, or none'));
  if ((head === null) !== (amount === null))
    return err(invalid('bounceChargeMinor', 'a bounce charge needs both a charge head and an amount, or neither'));
  // OQ-150: whole minutes from 15 to 10,080 (7 days), as migration 0069 checks.
  const validity = next.onlineOrderValidityMinutes;
  if (typeof validity !== 'number' || !validOnlineOrderValidity(validity))
    return err(invalid('onlineOrderValidityMinutes', 'must be a whole number of minutes from 15 to 10080'));

  return ok({
    partialPaymentsEnabled: next.partialPaymentsEnabled as boolean,
    partialMinimumMinor: next.partialMinimumMinor as bigint | null,
    creditOnReceipt: next.creditOnReceipt as boolean,
    frontDeskCashLimitMinor: next.frontDeskCashLimitMinor as bigint,
    backdateLimitDays: next.backdateLimitDays as number,
    bounceChargeHeadId: head as string | null,
    bounceChargeMinor: amount as bigint | null,
    onlineOrderValidityMinutes: validity,
  });
}
