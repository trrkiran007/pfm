import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';

/**
 * BIL-01 charge heads (pure). A head is a named type of charge with its tax rate in basis points, its HSN/SAC code, its
 * ledger code and its allocation priority (used by the Slice 5 allocation order). Validation is the domain's: every
 * field is checked here, never trusted from the transport layer.
 */
export interface ChargeHeadInput {
  readonly name: unknown;
  readonly taxRateBp: unknown;
  readonly hsnSac: unknown;
  readonly ledgerCode: unknown;
  readonly allocationPriority: unknown;
}

export interface ChargeHeadValues {
  readonly name: string;
  /** BIL-01 / OQ-70: 0 is allowed (exempt or nil-rated); the accountant sets each rate (LG-05). */
  readonly taxRateBp: number;
  readonly hsnSac: string | null;
  readonly ledgerCode: string | null;
  /** Lower values are allocated first; unique per property among live heads (see the migration). */
  readonly allocationPriority: number;
}

const invalid = (field: string, message: string): DomainError =>
  domainError('VALIDATION_FAILED', 'Validation failed', [{ field, message }]);

/** Printable ASCII only. Checked on the raw input, before any case change (upper-casing can change the length of text). */
const ASCII_PRINTABLE = /^[\x20-\x7E]*$/;
/** M1: the invoice rule (invoice lines take the same code): digits only, 2 to 8. */
const HSN_SAC = /^[0-9]{2,8}$/;
const LEDGER_CODE = /^[A-Za-z0-9_.-]{1,32}$/;

export function chargeHeadValues(input: ChargeHeadInput): Result<ChargeHeadValues, DomainError> {
  const { name, taxRateBp, hsnSac, ledgerCode, allocationPriority } = input;

  if (typeof name !== 'string') return err(invalid('name', 'must be text'));
  const trimmedName = name.trim();
  if (trimmedName.length < 1 || trimmedName.length > 100 || trimmedName.includes('\u0000'))
    return err(invalid('name', 'must be 1 to 100 characters'));

  if (typeof taxRateBp !== 'number' || !Number.isInteger(taxRateBp) || taxRateBp < 0 || taxRateBp > 10_000)
    return err(invalid('taxRateBp', 'must be a whole number of basis points from 0 to 10000'));

  let hsn: string | null = null;
  if (hsnSac !== null) {
    if (typeof hsnSac !== 'string' || !ASCII_PRINTABLE.test(hsnSac))
      return err(invalid('hsnSac', 'must use ASCII letters and digits only'));
    hsn = hsnSac.trim();
    if (!HSN_SAC.test(hsn)) return err(invalid('hsnSac', 'must be 2 to 8 digits'));
  }

  let ledger: string | null = null;
  if (ledgerCode !== null) {
    if (typeof ledgerCode !== 'string' || !ASCII_PRINTABLE.test(ledgerCode))
      return err(invalid('ledgerCode', 'must use ASCII characters only'));
    ledger = ledgerCode.trim();
    if (!LEDGER_CODE.test(ledger))
      return err(invalid('ledgerCode', 'must be 1 to 32 letters, digits, dots, hyphens or underscores'));
  }

  if (
    typeof allocationPriority !== 'number' ||
    !Number.isInteger(allocationPriority) ||
    allocationPriority < 1 ||
    allocationPriority > 1000
  )
    return err(invalid('allocationPriority', 'must be a whole number from 1 to 1000'));

  return ok({ name: trimmedName, taxRateBp, hsnSac: hsn, ledgerCode: ledger, allocationPriority });
}
