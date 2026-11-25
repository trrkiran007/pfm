import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';

/**
 * Input of the ad-hoc invoice (BIL-08) and of a cancel (BIL-10). Pure: the presentation layer parses the transport shape,
 * this checks the business shape and turns money into bigint paise (BR-MNY-01). Unknown fields are refused, so a
 * document number can never ride along as a lookup key (ADR-0008).
 */

export const MAX_INVOICE_LINES = 50;
export const MAX_LINE_DESCRIPTION = 200;
export const MAX_CANCEL_REASON = 300;
/** A single line is at most Rs 10 billion: far above any levy, far below the safe integer limit. */
export const MAX_LINE_AMOUNT_MINOR = 1_000_000_000_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HSN_SAC_RE = /^\d{2,8}$/;

export type InvoiceTarget = { readonly kind: 'unit' | 'member'; readonly id: string };

export interface ValidInvoiceLine {
  readonly description: string;
  readonly hsnSac: string | null;
  readonly taxRateBp: bigint;
  readonly amountMinor: bigint;
  /** I4 slice 5 (0034): the charge head snapshot of a run's line (required on a recurring charge line). */
  readonly chargeHeadId?: string | null;
  readonly allocationPriority?: number | null;
  readonly ledgerCode?: string | null;
}

/**
 * m6: an ad-hoc line that names a charge head. The client sends no tax rate, HSN or ledger: the server takes them from
 * the head when it posts (as a run's lines do). `description` defaults to the head's name.
 */
export interface ValidChargeHeadLine {
  readonly chargeHeadId: string;
  readonly description: string | null;
  readonly amountMinor: bigint;
  /** Never set on a charge head line: the tax fields belong to the head, read on the server. Declared so both shapes read alike. */
  readonly hsnSac?: undefined;
  readonly taxRateBp?: undefined;
}

export interface ValidCreateInvoice {
  readonly target: InvoiceTarget;
  readonly lines: readonly (ValidInvoiceLine | ValidChargeHeadLine)[];
}

/** m6: the fields of a charge head line; the legacy line (tax rate and HSN typed in) is the other shape. */
const CHARGE_HEAD_LINE_KEYS = ['chargeHeadId', 'description', 'amountMinor'];
const TAX_LINE_KEYS = ['description', 'hsnSac', 'taxRateBp', 'amountMinor'];

const invalid = (field: string, message: string): DomainError =>
  domainError('VALIDATION_FAILED', 'Validation failed', [{ field, message }]);

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function refuseUnknown(value: Record<string, unknown>, allowed: readonly string[], prefix: string): DomainError | null {
  const extra = Object.keys(value).find((k) => !allowed.includes(k));
  return extra === undefined ? null : invalid(prefix + extra, 'is not a field of this request');
}

function parseTarget(value: unknown): Result<InvoiceTarget, DomainError> {
  if (!isPlainObject(value)) return err(invalid('target', 'names one unit or one member'));
  const extra = refuseUnknown(value, ['unitId', 'memberId'], 'target.');
  if (extra) return err(extra);
  const { unitId, memberId } = value;
  const named = [unitId, memberId].filter((v) => v !== undefined);
  if (named.length !== 1) return err(invalid('target', 'names exactly one of unitId or memberId'));
  if (unitId !== undefined) {
    if (typeof unitId !== 'string' || !UUID_RE.test(unitId)) return err(invalid('target.unitId', 'must be an id'));
    return ok({ kind: 'unit', id: unitId });
  }
  if (typeof memberId !== 'string' || !UUID_RE.test(memberId)) return err(invalid('target.memberId', 'must be an id'));
  return ok({ kind: 'member', id: memberId });
}

/** m6: a line with a charge head: the head's id, an optional description and the amount; tax and HSN are refused. */
function parseChargeHeadLine(value: Record<string, unknown>, index: number): Result<ValidChargeHeadLine, DomainError> {
  const at = (field: string) => `lines[${index}].${field}`;
  const extra = refuseUnknown(value, CHARGE_HEAD_LINE_KEYS, `lines[${index}].`);
  if (extra) return err(extra);
  const chargeHeadId = value.chargeHeadId;
  if (typeof chargeHeadId !== 'string' || !UUID_RE.test(chargeHeadId))
    return err(invalid(at('chargeHeadId'), 'must be an id'));
  let description: string | null = null;
  if (value.description !== undefined && value.description !== null) {
    const trimmed = typeof value.description === 'string' ? value.description.trim() : '';
    if (trimmed.length < 1 || trimmed.length > MAX_LINE_DESCRIPTION)
      return err(invalid(at('description'), 'must be 1 to 200 characters'));
    description = trimmed;
  }
  const amount = value.amountMinor;
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 1 || amount > MAX_LINE_AMOUNT_MINOR)
    return err(invalid(at('amountMinor'), 'must be a whole number of paise, greater than zero'));
  return ok({ chargeHeadId, description, amountMinor: BigInt(amount) });
}

function parseLine(value: unknown, index: number): Result<ValidInvoiceLine | ValidChargeHeadLine, DomainError> {
  const at = (field: string) => `lines[${index}].${field}`;
  if (!isPlainObject(value)) return err(invalid(`lines[${index}]`, 'must be an object'));
  if (value.chargeHeadId !== undefined) return parseChargeHeadLine(value, index);
  const extra = refuseUnknown(value, TAX_LINE_KEYS, `lines[${index}].`);
  if (extra) return err(extra);
  const description = typeof value.description === 'string' ? value.description.trim() : '';
  if (description.length < 1 || description.length > MAX_LINE_DESCRIPTION)
    return err(invalid(at('description'), 'must be 1 to 200 characters'));
  let hsnSac: string | null = null;
  if (value.hsnSac !== undefined && value.hsnSac !== null) {
    if (typeof value.hsnSac !== 'string' || !HSN_SAC_RE.test(value.hsnSac))
      return err(invalid(at('hsnSac'), 'must be 2 to 8 digits'));
    hsnSac = value.hsnSac;
  }
  const rate = value.taxRateBp;
  if (typeof rate !== 'number' || !Number.isSafeInteger(rate) || rate < 0 || rate > 10_000)
    return err(invalid(at('taxRateBp'), 'must be a whole number of basis points from 0 to 10000'));
  const amount = value.amountMinor;
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 1 || amount > MAX_LINE_AMOUNT_MINOR)
    return err(invalid(at('amountMinor'), 'must be a whole number of paise, greater than zero'));
  return ok({ description, hsnSac, taxRateBp: BigInt(rate), amountMinor: BigInt(amount) });
}

/** BIL-08: exactly one target (a unit or a member), one to fifty lines, every amount a positive integer of paise. */
export function validateCreateInvoice(input: unknown): Result<ValidCreateInvoice, DomainError> {
  if (!isPlainObject(input)) return err(invalid('body', 'must be an object'));
  const extra = refuseUnknown(input, ['target', 'lines'], '');
  if (extra) return err(extra);
  const target = parseTarget(input.target);
  if (!target.ok) return target;
  const { lines } = input;
  if (!Array.isArray(lines) || lines.length < 1 || lines.length > MAX_INVOICE_LINES)
    return err(invalid('lines', `must hold 1 to ${MAX_INVOICE_LINES} lines`));
  const parsed: (ValidInvoiceLine | ValidChargeHeadLine)[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = parseLine(lines[i], i);
    if (!line.ok) return line;
    parsed.push(line.value);
  }
  return ok({ target: target.value, lines: parsed });
}

/** BIL-10 / CLAUDE.md section 8: a reason of 1 to 300 characters and the version as last read. */
export function validateCancelInvoice(input: unknown): Result<{ reason: string; version: number }, DomainError> {
  if (!isPlainObject(input)) return err(invalid('body', 'must be an object'));
  const extra = refuseUnknown(input, ['reason', 'version'], '');
  if (extra) return err(extra);
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (reason.length < 1 || reason.length > MAX_CANCEL_REASON)
    return err(invalid('reason', 'is required and must be 1 to 300 characters'));
  const { version } = input;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1)
    return err(invalid('version', 'must be a whole number from 1'));
  return ok({ reason, version });
}
