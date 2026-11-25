/**
 * Reason codes of invoice-run items (BIL-05) mapped to messages. The codes are the API's stable list; a code this
 * client does not know shows the generic reason, never the raw code.
 */
export const RUN_EXCEPTION_CODES = [
  'NO_FEE_PLAN',
  'PLAN_CYCLE_MISMATCH',
  'NO_APPLICABLE_LINE',
  'LINE_NEEDS_UNIT',
  'NO_AREA',
  'UNIT_OF_MEASURE_MISMATCH',
  'CHARGE_HEAD_MISSING',
  'LEDGER_CODE_MISSING',
  'ZERO_TOTAL',
  'AMOUNT_OUT_OF_RANGE',
  // PRK-09 (OQ-76): parking billed separately, with its flag off or its terms not set.
  'PARKING_FLAG_OFF',
  'PARKING_NOT_CONFIGURED',
] as const;

export const RUN_SKIP_CODES = [
  'ALREADY_INVOICED',
  'VACANT_SKIPPED',
  'UNIT_BLOCKED',
  'UNIT_NOT_BILLABLE',
  'MEMBER_IS_OCCUPANT',
] as const;

export const RUN_POSTER_CODES = ['TAX_REGISTRATION_REQUIRED', 'UNIT_NOT_FOUND'] as const;

export const RUN_WARNING_CODES = ['VACANT_UNIT', 'LINE_AMOUNT_ZERO'] as const;

/** Every reason code with a message (exceptions, skips and the poster's refusals). */
export const RUN_REASON_CODES: readonly string[] = [...RUN_EXCEPTION_CODES, ...RUN_SKIP_CODES, ...RUN_POSTER_CODES];

const KNOWN = new Set<string>(RUN_REASON_CODES);
const KNOWN_WARNINGS = new Set<string>(RUN_WARNING_CODES);

/** The message key of a run item's reason code. */
export function runItemReasonKey(code: string | null | undefined): string {
  return code && KNOWN.has(code) ? `billing.reason.${code}` : 'billing.reason.unknown';
}

/** The message key of a warning shown beside an item (for example a vacant unit that is billed). */
export function runWarningKey(code: string): string {
  return KNOWN_WARNINGS.has(code) ? `billing.warning.${code}` : 'billing.warning.unknown';
}

const STATES = ['previewed', 'awaiting_approval', 'posting', 'posted', 'failed', 'discarded'] as const;

/** The message key of a run state (the run's own state, never inferred from the counts). */
export function runItemStateKey(state: string): string {
  return (STATES as readonly string[]).includes(state) ? `billing.runState.${state}` : 'billing.runState.unknown';
}
