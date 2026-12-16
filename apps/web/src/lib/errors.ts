/** Error codes the screens translate. Anything else falls back to the generic message (CLAUDE.md section 8). */
export const TRANSLATED_CODES = [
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
  // I6 slice 1 (AMN-04, OQ-208): a paid price rule without its charge head (422).
  'CHARGE_HEAD_REQUIRED',
  'VERSION_CONFLICT',
  'INVALID_STATE',
  'MODULE_DISABLED',
  'FORBIDDEN',
  'NOT_FOUND',
  'VALIDATION_FAILED',
  'IDEMPOTENCY_KEY_REUSED',
  'IDEMPOTENCY_IN_PROGRESS',
  'RATE_LIMITED',
  // I4 billing (stable codes, CLAUDE.md section 8)
  'NUMBER_SERIES_IN_USE',
  'ENTITY_CHANGE_BLOCKED',
  'ENTITY_CHANGE_PENDING',
  'PREVIEW_STALE',
  'RUN_EXISTS',
  'NO_COLLECTING_ENTITY',
  'INVOICE_HAS_ALLOCATIONS',
  'NUMBER_SERIES_EXHAUSTED',
  'OPENING_SET_ACTIVE',
  'OPENING_FILE_TOO_LARGE',
  'AMOUNT_OUT_OF_RANGE',
  'CREDIT_DATE_IN_FUTURE',
  'UNIT_NOT_BILLABLE',
  'MEMBER_NOT_BILLABLE',
  'RUN_NOT_DUE',
  'PROPERTY_ARCHIVED',
  // m5: returned by the invoice endpoints (422)
  'TAX_REGISTRATION_REQUIRED',
  'UNIT_BLOCKED',
  // I5 payments and receipts (stable codes documented on the payment operations)
  'ALLOCATION_STALE',
  'COLLECTION_LINES_LIMIT',
  'GATEWAY_NOT_CONFIGURED',
  'GATEWAY_UNAVAILABLE',
  'CONFLICT',
  'CLIENT_UPDATE_REQUIRED',
  'IDEMPOTENCY_KEY_INVALID',
  // I5 slice 9 (Q-12): a P1 route while its flag is off (the screens hide themselves; a stray answer reads well).
  'FEATURE_DISABLED',
  // I6 paid bookings (BKG-04, BKG-06, BKG-12, BR-BKG-06, OQ-213, OQ-235, OQ-246): stable codes of the booking operations.
  'BOOKING_DEFAULTER_BLOCKED',
  'BOOKING_CHARGE_NOT_POSTABLE',
  'BOOKING_PAYMENT_NEEDS_APPROVAL',
  'INSUFFICIENT_CREDIT',
  'HOLD_EXPIRED',
  'COLLECTING_ENTITY_CHANGED',
  'CONVENIENCE_FEE_CHANGED',
  'DEPOSIT_RELEASE_EXCEEDS_HELD',
  'BOOKING_ACCOUNT_NOT_VISIBLE',
  'BOOKING_AMOUNT_TOO_LARGE',
  // I6 slice 7 fix (OQ-289, R31): the amenity create and update routes (POST and PATCH) only: turning on the defaulter block while
  // billing is off for the property (422). No booking operation answers it.
  'DEFAULTER_BLOCK_NEEDS_BILLING',
  // I7 slice 9 (COM-04, COM-05, COM-06, COM-08, COM-09, BR-COM-06): the stable codes of the communications operations.
  'FINANCIAL_NOTICE_CHANNEL_REQUIRED',
  'WHATSAPP_CONSENT_REQUIRED',
  'TEMPLATE_MERGE_FIELD_UNKNOWN',
  'TEMPLATE_NOT_APPROVED',
  'AUDIENCE_EMPTY',
  'PLAN_LIMIT_REACHED',
  'CHANNEL_NOT_IN_PLAN',
  'ACTIVE_PROPERTY_REQUIRED',
  'PROPERTY_TIMEZONE_INVALID',
] as const;
const TRANSLATED: ReadonlySet<string> = new Set(TRANSLATED_CODES);

/** The stable `error.code` of an API error envelope, if there is one. */
export function errorCodeOf(error: unknown): string | undefined {
  const code = (error as { error?: { code?: unknown } } | undefined)?.error?.code;
  return typeof code === 'string' ? code : undefined;
}

/** The message key (en.json) for an error code. Unknown or missing codes use the generic message. */
export function errorMessageKey(code: string | undefined): string {
  return code !== undefined && TRANSLATED.has(code) ? `errors.${code}` : 'common.error';
}
