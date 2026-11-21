import { domainError, err, ErrorCodes, ok, type DomainError, type Result } from '@propsquare/shared-kernel';

/** Field-level validation issue, returned in error details (section 11). */
export interface FieldIssue {
  readonly field: string;
  readonly message: string;
}

/** Collects field issues; `result` turns them into VALIDATION_FAILED or the value. */
export class Issues {
  private readonly list: FieldIssue[] = [];
  add(field: string, message: string): this {
    this.list.push({ field, message });
    return this;
  }
  get any(): boolean {
    return this.list.length > 0;
  }
  result<T>(value: T): Result<T, DomainError> {
    return this.any
      ? err(
          domainError(
            ErrorCodes.VALIDATION_FAILED,
            'Validation failed',
            this.list.map((i) => ({ ...i })),
          ),
        )
      : ok(value);
  }
}

/** A single-issue validation failure, for helpers that return early. */
export function invalid(field: string, message: string): DomainError {
  return domainError(ErrorCodes.VALIDATION_FAILED, 'Validation failed', [{ field, message }]);
}

export const VALIDATION_FAILED = ErrorCodes.VALIDATION_FAILED;
