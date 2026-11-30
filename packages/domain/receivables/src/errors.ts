/**
 * Stable receivables error codes (CLAUDE.md section 8). Presentation maps them to HTTP statuses through the
 * application kernel's table; the codes themselves are documented per operation in the contract.
 */
export const ReceivablesErrorCodes = {
  /** RWA-01 / OQ-67: a change is refused while an account holds balance or advance, or a run is unfinished. */
  ENTITY_CHANGE_BLOCKED: 'ENTITY_CHANGE_BLOCKED',
  /** OQ-67: a change is already scheduled, or posting waits for one to take effect. */
  ENTITY_CHANGE_PENDING: 'ENTITY_CHANGE_PENDING',
  /** ADM-04 / OQ-68: prefix or next number is locked after first use. */
  NUMBER_SERIES_IN_USE: 'NUMBER_SERIES_IN_USE',
  /** BR-MNY-05 / OQ-82: the 6-digit sequence of one series and year is used up. Only the sequence answers this code. */
  NUMBER_SERIES_EXHAUSTED: 'NUMBER_SERIES_EXHAUSTED',
  /** BR-MNY-05 / ADR-0007: no collecting entity is in force on the issue date (posting refuses). */
  NO_COLLECTING_ENTITY: 'NO_COLLECTING_ENTITY',
  /** BR-BIL-08 / OQ-62: an invoice with a payment or a net credit application cannot be cancelled. */
  INVOICE_HAS_ALLOCATIONS: 'INVOICE_HAS_ALLOCATIONS',
  /** BR-MNY-01: an amount, total or balance would pass 2^53-1 paise; nothing is written, no number is taken. */
  AMOUNT_OUT_OF_RANGE: 'AMOUNT_OUT_OF_RANGE',
  /** OQ-70: an entity without a tax registration cannot post a line with a tax rate above zero. */
  TAX_REGISTRATION_REQUIRED: 'TAX_REGISTRATION_REQUIRED',
  /** BR-BIL-04: a blocked unit is never invoiced (OQ-74 exempts opening dues only). */
  UNIT_BLOCKED: 'UNIT_BLOCKED',
  /** BR-PRK-08: a parking space is never invoiced on its own. */
  UNIT_NOT_BILLABLE: 'UNIT_NOT_BILLABLE',
  /** I4 slice 5 (BR-BIL-01, OQ-03): a live recurring run already exists for the property and period. */
  RUN_EXISTS: 'RUN_EXISTS',
  /** I4 slice 5 (OQ-66): the inputs changed after the preview; the run must be previewed again. */
  PREVIEW_STALE: 'PREVIEW_STALE',
  /** I4 slice 5 (A5, M7, OQ-66): a recurring run cannot post before its period's invoice date (property-local). */
  RUN_NOT_DUE: 'RUN_NOT_DUE',
  /** I4 slice 5 (BR-BIL-01): the account is already invoiced for this plan and period (an item skip, never a request error). */
  ALREADY_INVOICED: 'ALREADY_INVOICED',
  /**
   * I5 slice 2 fix (architect M4, PAY-06): a waiting payment's recorded manual allocation no longer fits the open invoices at
   * confirmation; the approver confirms with an explicit allocation override, or rejects.
   */
  ALLOCATION_STALE: 'ALLOCATION_STALE',
  /**
   * I6 slice 1 (OQ-208): a booking charge the property could not post (an unusable charge head, no collecting entity in
   * force, a taxed fee without the entity's tax registration, or an amount an invoice could not state). 422.
   */
  BOOKING_CHARGE_NOT_POSTABLE: 'BOOKING_CHARGE_NOT_POSTABLE',
} as const;
export type ReceivablesErrorCode = (typeof ReceivablesErrorCodes)[keyof typeof ReceivablesErrorCodes];
