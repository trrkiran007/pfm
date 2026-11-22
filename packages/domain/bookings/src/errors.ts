import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';

/** Booking-domain codes that the presentation maps to HTTP statuses (CLAUDE.md section 8). */
export const BookingErrorCodes = {
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  INVALID_STATE: 'INVALID_STATE',
  SLOT_UNAVAILABLE: 'SLOT_UNAVAILABLE',
} as const;

export interface FieldIssue {
  readonly field: string;
  readonly message: string;
}

/** Collects every field problem of one input so the caller sees them all at once (400 VALIDATION_FAILED). */
export class Issues {
  private readonly list: FieldIssue[] = [];

  add(field: string, message: string): void {
    this.list.push({ field, message });
  }

  get failed(): boolean {
    return this.list.length > 0;
  }

  result<T>(value: T): Result<T, DomainError> {
    return this.failed ? err(validationError(this.list)) : ok(value);
  }
}

export const validationError = (issues: readonly FieldIssue[]): DomainError =>
  domainError(BookingErrorCodes.VALIDATION_FAILED, 'Validation failed', issues.map((i) => ({ ...i })));

export const invalidField = (field: string, message: string): Result<never, DomainError> =>
  err(validationError([{ field, message }]));

export const isInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
