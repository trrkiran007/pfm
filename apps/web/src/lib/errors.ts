/** Error codes the screens translate. Anything else falls back to the generic message (CLAUDE.md section 8). */
const TRANSLATED = new Set([
  'BOOKING_SLOT_TAKEN',
  'CAPACITY_EXCEEDED',
  'BOOKING_LIMIT_REACHED',
  'SLOT_UNAVAILABLE',
  'OUTSIDE_BOOKING_WINDOW',
  'IDEMPOTENCY_KEY_REQUIRED',
  'TERMS_CHANGED',
  'TERMS_NOT_ACCEPTED',
  'NOT_ELIGIBLE',
  'PAID_BOOKING_NOT_AVAILABLE',
  'VERSION_CONFLICT',
  'INVALID_STATE',
  'MODULE_DISABLED',
  'FORBIDDEN',
  'NOT_FOUND',
  'VALIDATION_FAILED',
  'IDEMPOTENCY_KEY_REUSED',
  'IDEMPOTENCY_IN_PROGRESS',
  'RATE_LIMITED',
]);

/** The stable `error.code` of an API error envelope, if there is one. */
export function errorCodeOf(error: unknown): string | undefined {
  const code = (error as { error?: { code?: unknown } } | undefined)?.error?.code;
  return typeof code === 'string' ? code : undefined;
}

/** The message key (en.json) for an error code. Unknown or missing codes use the generic message. */
export function errorMessageKey(code: string | undefined): string {
  return code !== undefined && TRANSLATED.has(code) ? `errors.${code}` : 'common.error';
}
