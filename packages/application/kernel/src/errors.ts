import { domainError, type DomainError } from '@propsquare/shared-kernel';

/** Stable application error codes (section 11). Presentation maps them to HTTP statuses. */
export const AppErrorCodes = {
  NOT_FOUND: 'NOT_FOUND',
  FORBIDDEN: 'FORBIDDEN',
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  CONFLICT: 'CONFLICT',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  INVALID_STATE: 'INVALID_STATE',
  MODULE_DISABLED: 'MODULE_DISABLED',
  FEATURE_DISABLED: 'FEATURE_DISABLED',
  PLAN_LIMIT_REACHED: 'PLAN_LIMIT_REACHED',
  PROPERTY_ARCHIVED: 'PROPERTY_ARCHIVED',
  RATE_LIMITED: 'RATE_LIMITED',
  OTP_INVALID: 'OTP_INVALID',
  OTP_EXPIRED: 'OTP_EXPIRED',
  OTP_ATTEMPTS_EXCEEDED: 'OTP_ATTEMPTS_EXCEEDED',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  ACCOUNT_LOCKED: 'ACCOUNT_LOCKED',
  MFA_REQUIRED: 'MFA_REQUIRED',
  UNVERIFIED_IDENTIFIER: 'UNVERIFIED_IDENTIFIER',
  INVITATION_INVALID: 'INVITATION_INVALID',
  SESSION_REVOKED: 'SESSION_REVOKED',
  SPACE_ALREADY_ALLOTTED: 'SPACE_ALREADY_ALLOTTED',
  SPACE_NOT_ASSIGNABLE: 'SPACE_NOT_ASSIGNABLE',
  SERVING_TAG_MISMATCH: 'SERVING_TAG_MISMATCH',
  DRAW_SHORTFALL: 'DRAW_SHORTFALL',
  DRAW_STALE: 'DRAW_STALE',
  // Idempotency-Key (ADR-0007, CLAUDE.md section 8).
  IDEMPOTENCY_KEY_REQUIRED: 'IDEMPOTENCY_KEY_REQUIRED',
  IDEMPOTENCY_KEY_INVALID: 'IDEMPOTENCY_KEY_INVALID',
  IDEMPOTENCY_KEY_REUSED: 'IDEMPOTENCY_KEY_REUSED',
  IDEMPOTENCY_IN_PROGRESS: 'IDEMPOTENCY_IN_PROGRESS',
  // Bookings (I3): documented in the booking contract (BR-BKG-01, BKG-02, AMN-05).
  BOOKING_SLOT_TAKEN: 'BOOKING_SLOT_TAKEN',
  TERMS_CHANGED: 'TERMS_CHANGED',
  TERMS_NOT_ACCEPTED: 'TERMS_NOT_ACCEPTED',
  NOT_ELIGIBLE: 'NOT_ELIGIBLE',
  // I6 slice 2 fix F6 (OQ-208): Receivables' price does not match the quote; an internal invariant, never a client error.
  BOOKING_CHARGE_INVARIANT: 'BOOKING_CHARGE_INVARIANT',
  // I6 slice 3 (BKG-04, OQ-218): the payment order of a lapsed or expired hold; the client quotes again.
  HOLD_EXPIRED: 'HOLD_EXPIRED',
  // I6 slice 3 (OQ-235, owner ruling R10): the collecting entity in force is not the one of the accepted quote.
  COLLECTING_ENTITY_CHANGED: 'COLLECTING_ENTITY_CHANGED',
  // I6 slice 3 fix F6 (PAY-09, OQ-246, owner ruling R17): the convenience fee of the chosen method changed since the quote.
  CONVENIENCE_FEE_CHANGED: 'CONVENIENCE_FEE_CHANGED',
  // I6 slice 3 fix F4 (owner ruling R15, BR-ACC-02): the booking's account is not one the consumer may view now.
  BOOKING_ACCOUNT_NOT_VISIBLE: 'BOOKING_ACCOUNT_NOT_VISIBLE',
  // I6 slice 4 (OQ-213): the account's usable credit does not cover the booking total (no mixed payment in MVP).
  INSUFFICIENT_CREDIT: 'INSUFFICIENT_CREDIT',
  // I6 slice 6 (BKG-06, OQ-214): an offline booking payment that would wait for an approval cannot hold a slot (422).
  BOOKING_PAYMENT_NEEDS_APPROVAL: 'BOOKING_PAYMENT_NEEDS_APPROVAL',
  // Receivables (I4, RWA-01, OQ-67, OQ-68, BR-MNY-05): documented in the receivables contract.
  ENTITY_CHANGE_BLOCKED: 'ENTITY_CHANGE_BLOCKED',
  ENTITY_CHANGE_PENDING: 'ENTITY_CHANGE_PENDING',
  NUMBER_SERIES_IN_USE: 'NUMBER_SERIES_IN_USE',
  NUMBER_SERIES_EXHAUSTED: 'NUMBER_SERIES_EXHAUSTED',
  NO_COLLECTING_ENTITY: 'NO_COLLECTING_ENTITY',
  AMOUNT_OUT_OF_RANGE: 'AMOUNT_OUT_OF_RANGE',
  UNIT_BLOCKED: 'UNIT_BLOCKED',
  UNIT_NOT_BILLABLE: 'UNIT_NOT_BILLABLE',
  OPENING_FILE_TOO_LARGE: 'OPENING_FILE_TOO_LARGE',
  // I4 slice 5 (BIL-05): one live recurring run per period, and a preview whose inputs changed.
  RUN_EXISTS: 'RUN_EXISTS',
  PREVIEW_STALE: 'PREVIEW_STALE',
  ALREADY_INVOICED: 'ALREADY_INVOICED',
  RUN_NOT_DUE: 'RUN_NOT_DUE',
  // I5 slice 2 fix (PAY-06, architect M4): a recorded manual allocation that went stale before confirmation.
  ALLOCATION_STALE: 'ALLOCATION_STALE',
  // I5 slice 4 (PAY-01 to PAY-03, PAY-08, NFR-13): online payments through the gateway.
  GATEWAY_NOT_CONFIGURED: 'GATEWAY_NOT_CONFIGURED',
  GATEWAY_UNAVAILABLE: 'GATEWAY_UNAVAILABLE',
  WEBHOOK_SIGNATURE_INVALID: 'WEBHOOK_SIGNATURE_INVALID',
  // I5 slice 7 fix (PAY-10, architect m7): a day with more reversal or pending lines than one summary lists (422).
  COLLECTION_LINES_LIMIT: 'COLLECTION_LINES_LIMIT',
  // I7 slice 1 (COM-05, COM-15, OQ-330, OQ-334): templates and the channels of a test send.
  TEMPLATE_MERGE_FIELD_UNKNOWN: 'TEMPLATE_MERGE_FIELD_UNKNOWN',
  TEMPLATE_NOT_APPROVED: 'TEMPLATE_NOT_APPROVED',
  WHATSAPP_CONSENT_REQUIRED: 'WHATSAPP_CONSENT_REQUIRED',
  CHANNEL_UNAVAILABLE: 'CHANNEL_UNAVAILABLE',
  // I7 slice 1 fix (COM-05, R6 / OQ-348): a reset whose platform default is missing (the data migration not applied).
  TEMPLATE_DEFAULT_MISSING: 'TEMPLATE_DEFAULT_MISSING',
  // I7 slice 2 (COM-06, COM-08): a financial notice must keep a channel (in-app); a property channel must be in the plan. 422.
  FINANCIAL_NOTICE_CHANNEL_REQUIRED: 'FINANCIAL_NOTICE_CHANNEL_REQUIRED',
  CHANNEL_NOT_IN_PLAN: 'CHANNEL_NOT_IN_PLAN',
  // I7 slice 2 fix (R14 m3): a consumer with no member in an active property has no preference matrix. 422.
  ACTIVE_PROPERTY_REQUIRED: 'ACTIVE_PROPERTY_REQUIRED',
  // I7 slice 4 (COM-07, ADR-0018): a messaging provider callback whose signature does not verify. 401.
  MESSAGING_WEBHOOK_SIGNATURE_INVALID: 'MESSAGING_WEBHOOK_SIGNATURE_INVALID',
  // I7 slice 6 fix (COM-03, OQ-400, owner ruling R42): a PUT on the platform default once the property has its own rule. 409.
  NOTIFICATION_RULE_OVERRIDDEN: 'NOTIFICATION_RULE_OVERRIDDEN',
  // I7 slice 7 (COM-04): an announcement whose audience resolves to nobody cannot be previewed or sent. 422 (the default).
  AUDIENCE_EMPTY: 'AUDIENCE_EMPTY',
  // I7 slice 7 fix (COM-04, owner ruling R50 M3): the property's stored timezone is not a valid zone, so an announcement cannot be
  // previewed or sent (its property day is undefined). 422 (the default).
  PROPERTY_TIMEZONE_INVALID: 'PROPERTY_TIMEZONE_INVALID',
} as const;
export type AppErrorCode = (typeof AppErrorCodes)[keyof typeof AppErrorCodes];

export const appError = (
  code: AppErrorCode,
  message: string,
  details?: ReadonlyArray<Record<string, unknown>>,
): DomainError => domainError(code, message, details);

/**
 * A2 (M2, CLAUDE.md section 9): the detail of a storage contention abort (a lock wait past lock_timeout, a serialization
 * failure or a deadlock). The transaction rolled back and nothing is decided: the caller may retry the whole job. It is a
 * 409 CONFLICT on the API, as before; only the job runner reads this marker.
 */
export const CONTENTION_DETAIL = { reason: 'contention' } as const;

/** True for an abort that is storage contention (retryable), never for a deterministic refusal. */
export const isContention = (error: DomainError): boolean =>
  (error.details ?? []).some((d) => d.reason === CONTENTION_DETAIL.reason);

/** HTTP status for each code; anything unlisted is a 422 business-rule violation. */
export const HTTP_STATUS_BY_CODE: Readonly<Record<string, number>> = {
  NOT_FOUND: 404,
  FORBIDDEN: 403,
  MODULE_DISABLED: 403,
  FEATURE_DISABLED: 404,
  UNAUTHENTICATED: 401,
  SESSION_REVOKED: 401,
  INVALID_CREDENTIALS: 401,
  MFA_REQUIRED: 401,
  VALIDATION_FAILED: 400,
  CONFLICT: 409,
  VERSION_CONFLICT: 409,
  INVALID_STATE: 409,
  RATE_LIMITED: 429,
  OTP_ATTEMPTS_EXCEEDED: 429,
  ACCOUNT_LOCKED: 423,
  // Property registry (I2): a space already allotted or no longer assignable is a conflict, not a rule failure.
  SPACE_ALREADY_ALLOTTED: 409,
  SPACE_NOT_ASSIGNABLE: 409,
  // A draw previewed on flats or spaces that have since changed is re-previewed, not confirmed (B2).
  DRAW_STALE: 409,
  IDEMPOTENCY_KEY_REQUIRED: 400,
  IDEMPOTENCY_KEY_INVALID: 400,
  // Same key, different request: a client error about the key, not a business rule (ADR-0007).
  IDEMPOTENCY_KEY_REUSED: 422,
  IDEMPOTENCY_IN_PROGRESS: 409,
  // Bookings (I3, BR-BKG-01, BKG-02): an exclusive slot taken or changed terms are conflicts; the
  // terms must be accepted first is a validation failure; a resident who may not book is forbidden.
  BOOKING_SLOT_TAKEN: 409,
  TERMS_CHANGED: 409,
  TERMS_NOT_ACCEPTED: 400,
  NOT_ELIGIBLE: 403,
  // I6 slice 2 fix F6 (architect m1): a price that does not match the quote is an internal error (500 with its stable code,
  // logged with ids and alerted by the use case), never a 409 the client could act on.
  BOOKING_CHARGE_INVARIANT: 500,
  // I6 slice 3 (BKG-04, OQ-218, OQ-235 / R10): a lapsed hold and a changed collecting entity are conflicts; the client re-quotes.
  HOLD_EXPIRED: 409,
  COLLECTING_ENTITY_CHANGED: 409,
  // I6 slice 3 fix F6 (R17): a changed fee is a conflict the client resolves by quoting again; F4 (R15) a business refusal.
  CONVENIENCE_FEE_CHANGED: 409,
  BOOKING_ACCOUNT_NOT_VISIBLE: 422,
  INSUFFICIENT_CREDIT: 422,
  // Receivables (I4): an entity change blocked or pending, a series locked after first use, are conflicts.
  ENTITY_CHANGE_BLOCKED: 409,
  ENTITY_CHANGE_PENDING: 409,
  NUMBER_SERIES_IN_USE: 409,
  // I4 slice 5 (BIL-05): a second live recurring run of a period and a stale preview are conflicts.
  RUN_EXISTS: 409,
  PREVIEW_STALE: 409,
  // I5 slice 2 fix (architect M4): a stale manual allocation at confirmation is a conflict with the invoices' current state.
  ALLOCATION_STALE: 409,
  // I5 slice 4: a webhook whose signature does not verify is a bad request; the gateway unreachable is a retryable 503. A
  // collecting entity without a gateway credential is a business rule (422, the default).
  WEBHOOK_SIGNATURE_INVALID: 400,
  GATEWAY_UNAVAILABLE: 503,
  // A5 (M7): a run posted before its invoice date is a business rule violation (422, the default).
  // I7 slice 1 (COM-01): a channel that cannot send now (provider down, not configured) is retryable; the template codes are 422.
  CHANNEL_UNAVAILABLE: 503,
  // I7 slice 1 fix: an unknown merge field is a validation error (R11 / OQ-353, as I7.md); a reset with no platform default to
  // fall back to is a conflict with the stored state (R6 / OQ-348). TEMPLATE_NOT_APPROVED and WHATSAPP_CONSENT_REQUIRED stay 422.
  TEMPLATE_MERGE_FIELD_UNKNOWN: 400,
  TEMPLATE_DEFAULT_MISSING: 409,
  // I7 slice 4 (ADR-0018 "Webhooks"): a provider callback without a valid signature is unauthenticated (no row is written).
  MESSAGING_WEBHOOK_SIGNATURE_INVALID: 401,
  // I7 slice 6 fix (R42 / OQ-400): the default is no longer the property's rule; `details` names the override to use instead.
  NOTIFICATION_RULE_OVERRIDDEN: 409,
};
export const httpStatusFor = (code: string): number => HTTP_STATUS_BY_CODE[code] ?? 422;
