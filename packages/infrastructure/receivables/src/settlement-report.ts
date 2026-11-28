import { createHash } from 'node:crypto';
import type { SettlementFiles, SettlementReportParser } from '@propsquare/application-receivables';
import type { SettlementLine } from '@propsquare/domain-receivables';
import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';

/**
 * I5 slice 9 (PAY-11, OQ-99, BR-MNY-01): the gateway settlement report file, parsed in infrastructure (CLAUDE.md section 4).
 *
 * Format (no format is named by the plan, so the brief's default): Razorpay's settlement reconciliation report as CSV, one entry
 * per row under a header row. Required columns, in any order: `entity_id` (the gateway id of the entry: `pay_...` for a payment),
 * `type` (`payment`, `refund`, `adjustment`, `transfer`, ...), `amount`, `fee` and `tax` in integer paise as Razorpay's
 * settlement reconciliation API reports them. Optional `currency` must be INR. Every other column (debit, credit, on_hold,
 * settled, created_at, settled_at, settlement_id, settlement_utr, order_id, method, notes, ...) is ignored: no personal data is
 * read or kept. A dashboard export with rupee decimals is refused (named in the refusal) rather than guessed (slice 9 report).
 * UTF-8 with an optional BOM, comma separated, RFC 4180 quoting, LF or CRLF. A refusal names the line and the column only, never
 * a cell's content.
 */
export const SETTLEMENT_REPORT_COLUMNS = ['entity_id', 'type', 'amount', 'fee', 'tax'] as const;

const MAX_MINOR = 9_007_199_254_740_991n;
const ENTITY_ID = /^[A-Za-z0-9_]{1,64}$/;
const TYPE = /^[a-z_]{1,32}$/;
const PAISE = /^-?\d{1,16}$/;

const refuse = (message: string): DomainError =>
  domainError('VALIDATION_FAILED', 'The settlement report could not be read', [{ field: 'file', message }]);

/** RFC 4180 rows; null when a quote is left open. */
function rowsOf(text: string): string[][] | null {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += c;
      continue;
    }
    if (c === '"' && cell === '') quoted = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (quoted) return null;
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

function paise(value: string): bigint | null {
  const v = value.trim();
  if (!PAISE.test(v)) return null;
  const n = BigInt(v);
  return n > MAX_MINOR || n < -MAX_MINOR ? null : n;
}

export class RazorpaySettlementReportParser implements SettlementReportParser {
  parse(
    bytes: Uint8Array,
  ): Result<{ readonly sha256: string; readonly lines: readonly SettlementLine[] }, DomainError> {
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return err(refuse('the file is not UTF-8 text'));
    }
    if (text.includes('\u0000')) return err(refuse('the file is not UTF-8 text'));
    if (text.startsWith('﻿')) text = text.slice(1);
    const rows = rowsOf(text);
    if (!rows) return err(refuse('the file has an unterminated quote'));
    const header = rows[0]?.map((h) => h.trim().toLowerCase());
    if (!header || header.every((h) => h === '')) return err(refuse('the file has no header row'));
    const at = new Map(header.map((h, i) => [h, i]));
    const missing = SETTLEMENT_REPORT_COLUMNS.filter((c) => !at.has(c));
    if (missing.length > 0) return err(refuse(`the header lacks the column(s) ${missing.join(', ')}`));
    const currencyAt = at.get('currency');
    const lines: SettlementLine[] = [];
    for (let r = 1; r < rows.length; r++) {
      const cells = rows[r]!;
      const lineNo = r + 1;
      if (cells.length === 1 && cells[0]!.trim() === '') continue;
      if (cells.length < header.length) return err(refuse(`line ${lineNo}: the row has fewer cells than the header`));
      const cell = (name: (typeof SETTLEMENT_REPORT_COLUMNS)[number]) => cells[at.get(name)!]!.trim();
      const type = cell('type').toLowerCase();
      if (!TYPE.test(type)) return err(refuse(`line ${lineNo}: type is not an entry type`));
      const entity = cell('entity_id');
      if (entity !== '' && !ENTITY_ID.test(entity)) return err(refuse(`line ${lineNo}: entity_id is not a gateway id`));
      if (type === 'payment' && entity === '') return err(refuse(`line ${lineNo}: entity_id is required on a payment`));
      const figures: Record<'amount' | 'fee' | 'tax', bigint> = { amount: 0n, fee: 0n, tax: 0n };
      for (const name of ['amount', 'fee', 'tax'] as const) {
        const v = paise(cell(name));
        if (v === null)
          return err(refuse(`line ${lineNo}: ${name} must be a whole number of paise within 2^53-1 (not rupees)`));
        figures[name] = v;
      }
      if (currencyAt !== undefined) {
        const currency = (cells[currencyAt] ?? '').trim().toUpperCase();
        if (currency !== '' && currency !== 'INR') return err(refuse(`line ${lineNo}: currency must be INR`));
      }
      lines.push({
        lineNo,
        type,
        gatewayPaymentId: type === 'payment' ? entity : null,
        amountMinor: figures.amount,
        feeMinor: figures.fee,
        taxMinor: figures.tax,
      });
    }
    return ok({ sha256, lines });
  }
}

/**
 * I5 slice 9 (PAY-11, API-07): the report file side of the object store: the signed POST of the shared upload signer and a read
 * of the stored bytes, refused (null) above the size bound so a larger object is never parsed.
 */
export function objectStoreSettlementFiles(
  signer: Pick<SettlementFiles, 'presignUpload'>,
  objects: { getObject?(key: string): Promise<Uint8Array | null> },
): SettlementFiles {
  return {
    presignUpload: (input) => signer.presignUpload(input),
    read: async (key, maxBytes) => {
      if (!objects.getObject) return null;
      const bytes = await objects.getObject(key);
      return bytes && bytes.length <= maxBytes ? bytes : null;
    },
  };
}
