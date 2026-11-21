import { domainError, ErrorCodes, type DomainError } from './domain-error';
import { err, ok, type Result } from './result';

/** One data row with its 1-based physical line number (the header is line 1). */
export interface CsvRow {
  readonly line: number;
  readonly cells: Readonly<Record<string, string>>;
}

export interface ParsedCsv {
  readonly headers: readonly string[];
  readonly rows: readonly CsvRow[];
}

/** Upper bound on data rows in one file (BRD import sizes are in the low thousands). */
export const MAX_CSV_ROWS = 10000;

/**
 * RFC 4180 parser: quoted fields, doubled quotes, CRLF or LF, embedded line breaks. A leading UTF-8
 * BOM is dropped, blank lines are skipped, and missing cells read as empty strings. Field values are
 * not trimmed here; callers decide.
 */
export function parseCsv(text: string): Result<ParsedCsv, DomainError> {
  const src = text.startsWith('﻿') ? text.slice(1) : text;
  const records: Array<{ line: number; fields: string[] }> = [];
  let fields: string[] = [];
  let field = '';
  let inQuotes = false;
  let quoted = false;
  let line = 1;
  let recordLine = 1;
  const endRecord = () => {
    fields.push(field);
    const isBlank = fields.length === 1 && fields[0] === '' && !quoted;
    if (!isBlank) records.push({ line: recordLine, fields });
    fields = [];
    field = '';
    quoted = false;
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i] as string;
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === '\n') line++;
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field === '') {
      inQuotes = true;
      quoted = true;
    } else if (ch === ',') {
      fields.push(field);
      field = '';
    } else if (ch === '\r' && src[i + 1] === '\n') {
      continue;
    } else if (ch === '\n' || ch === '\r') {
      endRecord();
      line++;
      recordLine = line;
    } else {
      field += ch;
    }
  }
  if (inQuotes) return err(domainError(ErrorCodes.VALIDATION_FAILED, 'Unterminated quoted field in CSV', [{ line }]));
  if (field !== '' || fields.length > 0 || quoted) endRecord();
  const header = records.shift();
  if (!header) return err(domainError(ErrorCodes.VALIDATION_FAILED, 'The file has no header row', [{ line: 1 }]));
  const headers = header.fields.map((h) => h.trim());
  if (headers.some((h) => h === '')) {
    return err(domainError(ErrorCodes.VALIDATION_FAILED, 'The header row has an empty column name', [{ line: 1 }]));
  }
  if (records.length > MAX_CSV_ROWS) {
    return err(domainError(ErrorCodes.VALIDATION_FAILED, `A file can hold at most ${MAX_CSV_ROWS} rows`));
  }
  const rows: CsvRow[] = records.map((r) => ({
    line: r.line,
    cells: Object.fromEntries(headers.map((h, idx) => [h, (r.fields[idx] ?? '').trim()])),
  }));
  return ok({ headers, rows });
}

const FORMULA_START = /^[=+\-@\t\r]/;

/**
 * Output cell for CSV downloads (templates, error reports): values that a spreadsheet would evaluate
 * as formulas get a leading apostrophe; fields with separators, quotes or line breaks are quoted.
 */
export function csvCell(value: string): string {
  const safe = FORMULA_START.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** Render a CSV document (CRLF line endings, RFC 4180). */
export function renderCsv(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const lines = [headers, ...rows].map((r) => r.map(csvCell).join(','));
  return lines.map((l) => `${l}\r\n`).join('');
}
