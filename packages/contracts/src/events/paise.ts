import { z } from '../zod';

/**
 * I6 slice 0 fix (BR-MNY-01, BR-MNY-02, BR-MNY-06, OQ-128): the canonical money and date primitives of the paid-booking event
 * payloads. Paise travel as decimal digit strings that a `bigint` column holds exactly: "0" or no leading zero, at most 19
 * digits, at most 9223372036854775807. A round-off line may be negative ("-49") but never "-0". A local date is a real calendar
 * date. The released I3 and I5 payloads keep their own (looser) definitions unchanged.
 */
const BIGINT_MAX = BigInt('9223372036854775807');
const BIGINT_MIN = -BIGINT_MAX - BigInt(1);

/**
 * A paise string as a bigint, or null when it is not an integer string. Zod still runs refinements after a failed format
 * check, so every refine reads money through this and skips what the format check already refused.
 */
export function paiseOf(v: unknown): bigint | null {
  return typeof v === 'string' && /^-?\d{1,20}$/.test(v) ? BigInt(v) : null;
}

export const CanonicalPaise = z
  .string()
  .regex(/^(0|[1-9]\d{0,18})$/, 'must be a canonical non-negative integer in paise')
  .refine((v) => {
    const n = paiseOf(v);
    return n === null || n <= BIGINT_MAX;
  }, 'must fit a bigint');

export const CanonicalSignedPaise = z
  .string()
  .regex(/^(0|-?[1-9]\d{0,18})$/, 'must be a canonical integer in paise')
  .refine((v) => {
    const n = paiseOf(v);
    return n === null || (n <= BIGINT_MAX && n >= BIGINT_MIN);
  }, 'must fit a bigint');

export const CalendarDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a calendar date YYYY-MM-DD')
  .refine((v) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return true;
    const [y, m, d] = v.split('-').map(Number) as [number, number, number];
    const t = new Date(Date.UTC(y, m - 1, d));
    return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
  }, 'must be a real calendar date');

/** The sum of paise strings as a bigint (never floating point, BR-MNY-01); null when any part is not an integer string. */
export function sumPaise(...values: readonly unknown[]): bigint | null {
  let total = BigInt(0);
  for (const v of values) {
    const n = paiseOf(v);
    if (n === null) return null;
    total += n;
  }
  return total;
}

/** Adds an issue when some but not all of `keys` are present on `value` (a group of facts that travel together). */
export function allOrNone(
  value: Record<string, unknown>,
  keys: readonly string[],
  ctx: z.RefinementCtx,
  label: string,
) {
  const present = keys.filter((k) => value[k] !== undefined);
  if (present.length === 0 || present.length === keys.length) return;
  for (const k of keys.filter((x) => value[x] === undefined))
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: [k], message: `${label}: all or none` });
}
