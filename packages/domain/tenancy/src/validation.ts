import {
  domainError,
  err,
  ErrorCodes,
  isValidTimeZone,
  ok,
  type DomainError,
  type Result,
} from '@propsquare/shared-kernel';

/** Field-level validation issue, returned in error details (section 11). */
export interface FieldIssue {
  readonly field: string;
  readonly message: string;
}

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

export const GSTIN_RE = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export const E164_RE = /^\+[1-9]\d{7,14}$/;
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const HEX_COLOUR_RE = /^#[0-9a-fA-F]{6}$/;
export const COUNTRY_RE = /^[A-Z]{2}$/;
export const CURRENCY_RE = /^[A-Z]{3}$/;

export function checkText(
  issues: Issues,
  field: string,
  value: unknown,
  opts: { required?: boolean; max: number; min?: number },
): void {
  if (value === undefined || value === null || value === '') {
    if (opts.required) issues.add(field, 'is required');
    return;
  }
  if (typeof value !== 'string') return void issues.add(field, 'must be text');
  const t = value.trim();
  if (t.length < (opts.min ?? (opts.required ? 1 : 0))) issues.add(field, 'is too short');
  if (t.length > opts.max) issues.add(field, `must be at most ${opts.max} characters`);
}

export function checkPattern(
  issues: Issues,
  field: string,
  value: unknown,
  re: RegExp,
  message: string,
  required = false,
): void {
  if (value === undefined || value === null || value === '') {
    if (required) issues.add(field, 'is required');
    return;
  }
  if (typeof value !== 'string' || !re.test(value)) issues.add(field, message);
}

export function checkTimeZone(issues: Issues, field: string, value: unknown, required = true): void {
  if (value === undefined || value === null || value === '') {
    if (required) issues.add(field, 'is required');
    return;
  }
  if (typeof value !== 'string' || !isValidTimeZone(value))
    issues.add(field, 'must be an IANA time zone, e.g. Asia/Kolkata');
}

/** Postal address on tenant and property records. */
export interface Address {
  readonly line1: string;
  readonly line2?: string | null;
  readonly city: string;
  readonly state: string;
  readonly postalCode: string;
  readonly country: string;
}

export function checkAddress(issues: Issues, field: string, value: unknown, required: boolean): void {
  if (value === undefined || value === null) {
    if (required) issues.add(field, 'is required');
    return;
  }
  if (typeof value !== 'object') return void issues.add(field, 'must be an address');
  const a = value as Record<string, unknown>;
  checkText(issues, `${field}.line1`, a.line1, { required: true, max: 200 });
  checkText(issues, `${field}.line2`, a.line2, { max: 200 });
  checkText(issues, `${field}.city`, a.city, { required: true, max: 100 });
  checkText(issues, `${field}.state`, a.state, { required: true, max: 100 });
  checkText(issues, `${field}.postalCode`, a.postalCode, { required: true, max: 20 });
  checkPattern(issues, `${field}.country`, a.country, COUNTRY_RE, 'must be an ISO 3166-1 alpha-2 code', true);
}
