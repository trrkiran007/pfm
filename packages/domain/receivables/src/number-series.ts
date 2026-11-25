import {
  compareLocalDate,
  domainError,
  err,
  financialYearOf,
  ok,
  type DomainError,
  type FinancialYear,
  type LocalDate,
  type Result,
} from '@propsquare/shared-kernel';
import { ReceivablesErrorCodes } from './errors';

/** BR-MNY-05 / OQ-01: a series is keyed by property, collecting entity, kind and financial year. */
export const SERIES_KINDS = ['invoice', 'opening'] as const;
export type SeriesKind = (typeof SERIES_KINDS)[number];

/** ADR-0008 / OQ-69 / OQ-82: a formatted number has at most 16 characters of letters, digits, hyphen and slash. */
export const NUMBER_MAX_LENGTH = 16;
export const PREFIX_MAX_LENGTH = 4;
export const SEQUENCE_DIGITS = 6;
export const SEQUENCE_MAX = 10 ** SEQUENCE_DIGITS - 1;
export const NEXT_NUMBER_MAX = SEQUENCE_MAX + 1;

const PREFIX_RE = /^[A-Z0-9-]{1,4}$/;

const invalid = (field: string, message: string): DomainError =>
  domainError('VALIDATION_FAILED', 'Validation failed', [{ field, message }]);

/**
 * D3: only ASCII letters are folded to upper case, so 'ß', 'ı' and 'ſ' stay what they are and fail the ASCII pattern
 * (String.prototype.toUpperCase would turn them into 'SS', 'I' and 'S').
 */
export function asciiUpperCase(value: string): string {
  return value.replace(/[a-z]+/g, (run) => run.toUpperCase());
}

/** OQ-69: upper-cased; letters, digits and hyphen only; at most four characters, so the number fits in 16. */
export function normalizePrefix(value: string): Result<string, DomainError> {
  const v = typeof value === 'string' ? asciiUpperCase(value.trim()) : '';
  if (!PREFIX_RE.test(v)) return err(invalid('prefix', 'must be 1 to 4 letters, digits or hyphens'));
  return ok(v);
}

/** The start year of the financial year a series belongs to (from the property-local date, BR-MNY-06). */
export function seriesStartYear(fy: FinancialYear): number {
  return Number(fy.start.slice(0, 4));
}

/** OQ-82: two-digit start and end years, e.g. 2026 (April start) gives "2627"; a January start gives "2626". */
export function financialYearCode(startYear: number, startMonth: number): string {
  const endYear = startMonth === 1 ? startYear : startYear + 1;
  return `${String(startYear % 100).padStart(2, '0')}${String(endYear % 100).padStart(2, '0')}`;
}

/** OQ-82: the label of a financial year: a January start has one calendar year, any other start is "start-end". */
export function financialYearLabel(startYear: number, startMonth: number): string {
  if (startMonth === 1) return String(startYear);
  return `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`;
}

/** OQ-66 / BR-MNY-05: the initial series is for the financial year of the later of the start date and today. */
export function initialSeriesYear(input: {
  effectiveFrom: LocalDate;
  today: LocalDate;
  financialYearStartMonth: number;
}): number {
  const reference = compareLocalDate(input.effectiveFrom, input.today) > 0 ? input.effectiveFrom : input.today;
  return seriesStartYear(financialYearOf(reference, input.financialYearStartMonth));
}

const DEFAULT_CANDIDATES: Readonly<Record<SeriesKind, readonly string[]>> = {
  invoice: [
    'INV',
    ...Array.from({ length: 8 }, (_, i) => `INV${i + 2}`),
    ...Array.from({ length: 90 }, (_, i) => `IN${i + 10}`),
  ],
  opening: [
    'OPN',
    ...Array.from({ length: 8 }, (_, i) => `OPN${i + 2}`),
    ...Array.from({ length: 90 }, (_, i) => `OP${i + 10}`),
  ],
};

/** OQ-83: the first default prefix of the kind that no series of the registration and year holds; null when none is left. */
export function firstFreeDefaultPrefix(kind: SeriesKind, taken: ReadonlySet<string>): string | null {
  return DEFAULT_CANDIDATES[kind].find((c) => !taken.has(c)) ?? null;
}

/** OQ-82: formatted number `PREFIX/YYYY/NNNNNN`. A sequence beyond the six digits is exhausted, never longer. */
export function formatNumber(input: {
  prefix: string;
  financialYearCode: string;
  sequence: number;
}): Result<string, DomainError> {
  if (!Number.isInteger(input.sequence) || input.sequence < 1 || input.sequence > SEQUENCE_MAX)
    return err(
      domainError(ReceivablesErrorCodes.NUMBER_SERIES_EXHAUSTED, 'The number series is used up for this year'),
    );
  const value = `${input.prefix}/${input.financialYearCode}/${String(input.sequence).padStart(SEQUENCE_DIGITS, '0')}`;
  if (value.length > NUMBER_MAX_LENGTH) return err(invalid('prefix', 'the formatted number exceeds 16 characters'));
  return ok(value);
}

/** BR-MNY-05: the number taken by an allocation and the next one to store (the caller holds the row lock). */
export function allocateSequence(nextNumber: number): Result<{ sequence: number; nextNumber: number }, DomainError> {
  if (!Number.isInteger(nextNumber) || nextNumber < 1 || nextNumber > SEQUENCE_MAX)
    return err(
      domainError(ReceivablesErrorCodes.NUMBER_SERIES_EXHAUSTED, 'The number series is used up for this year'),
    );
  return ok({ sequence: nextNumber, nextNumber: nextNumber + 1 });
}

export function validateNextNumber(value: number): Result<number, DomainError> {
  if (!Number.isInteger(value) || value < 1 || value > NEXT_NUMBER_MAX)
    return err(invalid('nextNumber', 'must be a whole number from 1 to 1000000'));
  return ok(value);
}

export interface SeriesSettings {
  readonly prefix: string;
  readonly nextNumber: number;
  /** ISO timestamp of the first issued number, or null while unused (ADM-04). */
  readonly firstUsedAt: string | null;
}

/**
 * ADM-04 / OQ-68: prefix and next number are editable until the first number is issued; afterwards a change to either
 * is refused. Restating the stored value is not a change.
 */
export function changeSeries(
  current: SeriesSettings,
  patch: { prefix?: string; nextNumber?: number },
): Result<{ prefix: string; nextNumber: number }, DomainError> {
  let prefix = current.prefix;
  let nextNumber = current.nextNumber;
  if (patch.prefix !== undefined) {
    const p = normalizePrefix(patch.prefix);
    if (!p.ok) return p;
    prefix = p.value;
  }
  if (patch.nextNumber !== undefined) {
    const n = validateNextNumber(patch.nextNumber);
    if (!n.ok) return n;
    nextNumber = n.value;
  }
  const changed = prefix !== current.prefix || nextNumber !== current.nextNumber;
  if (changed && current.firstUsedAt !== null)
    return err(
      domainError(
        ReceivablesErrorCodes.NUMBER_SERIES_IN_USE,
        'The series has issued numbers; its prefix and next number are locked',
      ),
    );
  return ok({ prefix, nextNumber });
}
