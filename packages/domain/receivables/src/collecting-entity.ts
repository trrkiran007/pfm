import {
  addDays,
  compareLocalDate,
  domainError,
  err,
  ok,
  type DomainError,
  type LocalDate,
  type Result,
} from '@propsquare/shared-kernel';
import { ReceivablesErrorCodes } from './errors';
import { asciiUpperCase } from './number-series';

/** RWA-01 bank details as entered. Stored envelope-encrypted by infrastructure, never returned in clear. */
export interface BankDetails {
  readonly accountHolderName: string;
  readonly accountNumber: string;
  readonly ifsc: string;
  readonly bankName: string;
}

/** What the API returns for bank details (masked, RWA-01). */
export interface MaskedBankDetails {
  readonly accountHolderName: string;
  readonly accountNumberMasked: string;
  readonly ifsc: string;
  readonly bankName: string;
}

/** The facts the entity rules need about one collecting entity of a property. */
export interface CollectingEntityFacts {
  readonly id: string;
  readonly effectiveFrom: LocalDate;
  readonly cancelled: boolean;
  /** True once any number series of the entity has issued a number (the entity is in use). */
  readonly used: boolean;
}

/** OQ-67 / OQ-04: what blocks a collecting-entity change. Counts come from the property's accounts and runs. */
export interface ChangeUsage {
  readonly accountsWithBalance: number;
  readonly accountsWithAdvance: number;
  readonly unfinishedRuns: number;
  /**
   * Architect M3 (I5 slice 2 fix): payments of the property not settled yet (pending confirmation, and from later slices a
   * cheque received or deposited and an online payment initiated). Absent counts as none.
   */
  readonly unsettledPayments?: number;
  /**
   * OQ-155 (I5 slice 5 fix): reversal requests of the property waiting for a decision. An approval is a money write under the
   * entity the payment was recorded with, so a waiting request blocks a change as an uncleared cheque does. Absent counts as none.
   */
  readonly pendingReversals?: number;
}

export type ChangeBlocker = 'balance' | 'advance' | 'unfinished_run' | 'unsettled_payment' | 'reversal_pending';

const invalid = (field: string, message: string): DomainError =>
  domainError('VALIDATION_FAILED', 'Validation failed', [{ field, message }]);

const ACCOUNT_NUMBER_RE = /^\d{6,18}$/;
const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const GSTIN_RE = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const NAME_MAX = 120;

function text(value: unknown, field: string, max: number): Result<string, DomainError> {
  const v = typeof value === 'string' ? value.trim() : '';
  if (v.length < 1 || v.length > max) return err(invalid(field, `must be 1 to ${max} characters`));
  // RWA-01: a NUL character is never stored (PostgreSQL text cannot hold it); it is a validation error, not a 500.
  if (v.includes('\u0000')) return err(invalid(field, 'must not contain a NUL character'));
  // The same class: a lone surrogate is not a character (PostgreSQL JSON refuses it, UTF-8 would silently replace it).
  if (/\p{Surrogate}/u.test(v)) return err(invalid(field, 'must be well-formed text'));
  return ok(v);
}

/** RWA-01: account holder, account number (6 to 18 digits), IFSC (fifth character 0) and bank name. */
export function validateBankDetails(
  input: Partial<Record<keyof BankDetails, unknown>>,
): Result<BankDetails, DomainError> {
  const holder = text(input.accountHolderName, 'accountHolderName', NAME_MAX);
  if (!holder.ok) return holder;
  const bank = text(input.bankName, 'bankName', NAME_MAX);
  if (!bank.ok) return bank;
  const number = typeof input.accountNumber === 'string' ? input.accountNumber.trim() : '';
  if (!ACCOUNT_NUMBER_RE.test(number)) return err(invalid('accountNumber', 'must be 6 to 18 digits'));
  // D3: ASCII is folded before the pattern check; a non-ASCII look-alike is refused, never folded.
  const ifsc = typeof input.ifsc === 'string' ? asciiUpperCase(input.ifsc.trim()) : '';
  if (!IFSC_RE.test(ifsc)) return err(invalid('ifsc', 'must be an IFSC code'));
  return ok({ accountHolderName: holder.value, accountNumber: number, ifsc, bankName: bank.value });
}

/** RWA-01: only the last four digits of the account number leave the server. */
export function maskBankDetails(b: BankDetails): MaskedBankDetails {
  const last4 = b.accountNumber.slice(-4);
  return {
    accountHolderName: b.accountHolderName,
    accountNumberMasked: `${'X'.repeat(b.accountNumber.length - 4)}${last4}`,
    ifsc: b.ifsc,
    bankName: b.bankName,
  };
}

/** RWA-01: an optional GSTIN-shaped tax registration, stored in upper case. Absent is allowed (OQ-70). */
export function validateTaxRegistration(value: string | null | undefined): Result<string | null, DomainError> {
  // D3: ASCII is folded before the pattern check; a non-ASCII look-alike is refused, never folded.
  const v = typeof value === 'string' ? asciiUpperCase(value.trim()) : '';
  if (v === '') return ok(null);
  if (!GSTIN_RE.test(v)) return err(invalid('taxRegistration', 'must be a 15 character tax registration'));
  return ok(v);
}

export function validateLegalName(value: unknown): Result<string, DomainError> {
  return text(value, 'legalName', 200);
}

/**
 * RWA-01: the first entity of a property may be back-dated, but not dated in the future, because postings before it
 * would have no entity. Defaults to the property-local today. When it already has an end (OQ-67), it starts before it.
 */
export function planFirstEntity(input: {
  today: LocalDate;
  requested?: LocalDate;
  endsOn?: LocalDate | null;
}): Result<LocalDate, DomainError> {
  const effective = input.requested ?? input.today;
  if (compareLocalDate(effective, input.today) > 0)
    return err(invalid('effectiveFrom', 'the first collecting entity cannot start in the future'));
  if (input.endsOn && compareLocalDate(effective, input.endsOn) >= 0)
    return err(invalid('effectiveFrom', 'must be before the end of the collecting entity'));
  // OQ-82: financial-year codes and series rows cover 2000 to 2999; an earlier date is a validation error.
  if (effective.slice(0, 4) < '2000') return err(invalid('effectiveFrom', 'must be in the year 2000 or later'));
  return ok(effective);
}

const live = (list: readonly CollectingEntityFacts[]) => list.filter((e) => !e.cancelled);

/** OQ-67: the scheduled change, if any: live and not yet in force on `today`. */
export function pendingOf(list: readonly CollectingEntityFacts[], today: LocalDate): CollectingEntityFacts | null {
  return live(list).find((e) => compareLocalDate(e.effectiveFrom, today) > 0) ?? null;
}

/** RWA-01: the entity in force on `date`: the latest live entity starting on or before it. */
export function effectiveOn(list: readonly CollectingEntityFacts[], date: LocalDate): CollectingEntityFacts | null {
  let best: CollectingEntityFacts | null = null;
  for (const e of live(list)) {
    if (compareLocalDate(e.effectiveFrom, date) > 0) continue;
    if (!best || compareLocalDate(e.effectiveFrom, best.effectiveFrom) > 0) best = e;
  }
  return best;
}

/**
 * OQ-67: a change takes effect the next property-local day. Refused while another change is pending, and when the
 * property has no entity yet (the first entity is created, not changed).
 */
export function planChange(input: {
  today: LocalDate;
  live: readonly CollectingEntityFacts[];
}): Result<{ effectiveFrom: LocalDate }, DomainError> {
  if (live(input.live).length === 0)
    return err(domainError('INVALID_STATE', 'The property has no collecting entity yet; create the first one'));
  if (pendingOf(input.live, input.today))
    return err(
      domainError(ReceivablesErrorCodes.ENTITY_CHANGE_PENDING, 'A collecting entity change is already scheduled'),
    );
  return ok({ effectiveFrom: addDays(input.today, 1) });
}

/** OQ-04 / OQ-67: the blockers of a change. An empty list means the change may be scheduled. */
export function blockersOfChange(usage: ChangeUsage): ChangeBlocker[] {
  const out: ChangeBlocker[] = [];
  if (usage.accountsWithBalance > 0) out.push('balance');
  if (usage.accountsWithAdvance > 0) out.push('advance');
  if (usage.unfinishedRuns > 0) out.push('unfinished_run');
  if ((usage.unsettledPayments ?? 0) > 0) out.push('unsettled_payment');
  if ((usage.pendingReversals ?? 0) > 0) out.push('reversal_pending');
  return out;
}

/** OQ-67: a scheduled change can be cancelled only before its date. */
export function cancelPendingChange(entity: CollectingEntityFacts, today: LocalDate): Result<true, DomainError> {
  if (entity.cancelled) return err(domainError('INVALID_STATE', 'The collecting entity is already cancelled'));
  if (compareLocalDate(entity.effectiveFrom, today) <= 0)
    return err(domainError('INVALID_STATE', 'The collecting entity is already in force and cannot be cancelled'));
  return ok(true);
}

export interface EditableFields {
  readonly legalName: true;
  readonly taxRegistration: true;
  readonly bankDetails: true;
  /** Only the first entity may move its effective date (a change date is fixed by OQ-67). */
  readonly effectiveFrom: boolean;
}

/** RWA-01: an entity is editable only while unused and not cancelled (INVALID_STATE otherwise). */
export function editableFields(
  entity: CollectingEntityFacts,
  opts: { isFirst: boolean },
): Result<EditableFields, DomainError> {
  if (entity.cancelled || entity.used)
    return err(domainError('INVALID_STATE', 'The collecting entity is in use and cannot be changed'));
  return ok({ legalName: true, taxRegistration: true, bankDetails: true, effectiveFrom: opts.isFirst });
}
