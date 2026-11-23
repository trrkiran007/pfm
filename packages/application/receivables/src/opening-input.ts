import { MAX_CSV_ROWS, parseCsv, type CsvRow } from '@propsquare/shared-kernel';
import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { MAX_MONEY_PAISE } from '@propsquare/domain-receivables';
import type { AccountParty } from './ports';
import type { LocalDate } from '@propsquare/shared-kernel';

/**
 * BIL-11 / OQ-02 / OQ-74: the opening-balance file. Pure: the transport hands over the text, this reads the exact header
 * and checks each row against its own fields only. Facts that need another context (the unit, the member, a parking
 * space, an opening set already in force) are checked by the use case before any write.
 */

export const OPENING_COLUMNS = ['kind', 'unitId', 'memberId', 'amountMinor', 'date'] as const;

/** M1 / OQ-81: the most data rows one commit loads (one transaction); a larger file is refused as OPENING_FILE_TOO_LARGE. */
export const MAX_OPENING_COMMIT_ROWS = 1_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AMOUNT_RE = /^[1-9]\d*$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export type OpeningKind = 'due' | 'advance';

export interface ValidOpeningRow {
  /** The 1-based data row (the header is not counted, as the registry import reports it). */
  readonly row: number;
  readonly kind: OpeningKind;
  readonly party: AccountParty;
  readonly amountMinor: bigint;
  /** A due: its original due date. An advance: its credit date. YYYY-MM-DD. */
  readonly date: LocalDate;
}

/** A row's first fault: the field it names and a stable code the caller reports (never a value or a name). */
export interface OpeningRowFault {
  readonly row: number;
  readonly field: (typeof OPENING_COLUMNS)[number];
  readonly code: 'INVALID_KIND' | 'ONE_PARTY' | 'INVALID_VALUE' | 'AMOUNT_OUT_OF_RANGE' | 'INVALID_DATE';
}

const fault = (row: number, field: OpeningRowFault['field'], code: OpeningRowFault['code']) =>
  err({ ...domainError('VALIDATION_FAILED', 'The opening row is not valid'), row, field, code } as DomainError &
    OpeningRowFault);

function realDate(text: string): boolean {
  const m = DATE_RE.exec(text);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

/** One row: the first fault wins, in the column order of the file. */
export function validateOpeningRow(
  row: number,
  cells: Readonly<Record<string, string>>,
): Result<ValidOpeningRow, DomainError & OpeningRowFault> {
  const kind = (cells.kind ?? '').trim();
  if (kind !== 'due' && kind !== 'advance') return fault(row, 'kind', 'INVALID_KIND');
  const unitId = (cells.unitId ?? '').trim();
  const memberId = (cells.memberId ?? '').trim();
  if ((unitId === '') === (memberId === '')) return fault(row, 'unitId', 'ONE_PARTY');
  if (unitId !== '' && !UUID_RE.test(unitId)) return fault(row, 'unitId', 'INVALID_VALUE');
  if (memberId !== '' && !UUID_RE.test(memberId)) return fault(row, 'memberId', 'INVALID_VALUE');
  const amount = (cells.amountMinor ?? '').trim();
  if (!AMOUNT_RE.test(amount)) return fault(row, 'amountMinor', 'INVALID_VALUE');
  const amountMinor = BigInt(amount);
  if (amountMinor > MAX_MONEY_PAISE) return fault(row, 'amountMinor', 'AMOUNT_OUT_OF_RANGE');
  const date = (cells.date ?? '').trim();
  if (!realDate(date)) return fault(row, 'date', 'INVALID_DATE');
  // UUIDs are case-insensitive (BIL-11): the party is the lower-case id, the form every lookup and key uses.
  const party: AccountParty =
    unitId !== ''
      ? { kind: 'unit', id: unitId.toLowerCase() }
      : { kind: 'member', id: memberId.toLowerCase() };
  return ok({ row, kind, party, amountMinor, date: date as LocalDate });
}

export interface OpeningFile {
  readonly rows: readonly CsvRow[];
}

/** The file as a whole: the exact header (every column once, nothing else) and at most MAX_CSV_ROWS data rows. */
export function readOpeningCsv(text: string): Result<OpeningFile, DomainError> {
  const parsed = parseCsv(text);
  if (!parsed.ok) return parsed;
  const headers = [...parsed.value.headers].map((h) => h.trim());
  const expected = [...OPENING_COLUMNS];
  const exact =
    headers.length === expected.length &&
    expected.every((c) => headers.includes(c)) &&
    new Set(headers).size === headers.length;
  if (!exact)
    return err(
      domainError('VALIDATION_FAILED', 'Validation failed', [
        { field: 'body', message: `the header must be ${OPENING_COLUMNS.join(',')}` },
      ]),
    );
  if (parsed.value.rows.length > MAX_CSV_ROWS)
    return err(
      domainError('VALIDATION_FAILED', 'Validation failed', [
        { field: 'body', message: `at most ${MAX_CSV_ROWS} rows per file` },
      ]),
    );
  return ok({ rows: parsed.value.rows });
}
