/**
 * ADR-0018: a template key names one notice of the catalogue (`booking.confirmed`, `staff.invoice_run.awaiting_approval`).
 * Lower-case segments of letters, digits, `_` and `-`, separated by single dots, at least two segments, at most 100 characters.
 */
export const TEMPLATE_KEY_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9][a-z0-9_-]*)+$/;

export const TEMPLATE_KEY_MAX_LENGTH = 100;

export const isTemplateKey = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= TEMPLATE_KEY_MAX_LENGTH && TEMPLATE_KEY_RE.test(value);
