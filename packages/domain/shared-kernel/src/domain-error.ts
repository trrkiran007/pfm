/**
 * A business-rule violation. `code` is the stable, documented API error code (section 11),
 * e.g. INVALID_STATE, BOOKING_SLOT_TAKEN, PLAN_LIMIT_REACHED. Presentation maps codes to HTTP status.
 */
export interface DomainError {
  readonly code: string;
  readonly message: string;
  readonly details?: ReadonlyArray<Readonly<Record<string, unknown>>>;
}

export const domainError = (
  code: string,
  message: string,
  details?: ReadonlyArray<Readonly<Record<string, unknown>>>,
): DomainError => (details ? { code, message, details } : { code, message });

export const ErrorCodes = {
  INVALID_STATE: 'INVALID_STATE',
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  CURRENCY_MISMATCH: 'CURRENCY_MISMATCH',
} as const;
