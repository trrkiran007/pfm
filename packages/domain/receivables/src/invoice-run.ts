import { defineStateMachine } from '@propsquare/shared-kernel';
import { invoiceTotals, type ComputedLine } from './invoice-amounts';
import { planAmounts, type PlanLineInput, type PlanUnit } from './fee-plan';
import type { Cycle } from './billing-settings';
import type { AssignmentTarget } from './resolution';
import { proRataMinor } from './pro-rata';

/**
 * BIL-05 / BR-BIL-01 / BR-BIL-02 / BR-BIL-04 / OQ-63 / OQ-72 (pure, deterministic). The preview of one account of an
 * invoice run: the plan's lines priced for the subject, taxed and totalled, or the exception or skip that keeps the
 * account out of the posting. Nothing here reads a store or a clock; the application passes every fact in.
 */

/** Run state machine (BIL-05, I4.md "Invoice runs"). `awaiting_approval` is created by the Slice 6 scheduler. */
export const INVOICE_RUN_STATES = [
  'previewed',
  'awaiting_approval',
  'posting',
  'posted',
  'failed',
  'discarded',
] as const;
export type InvoiceRunState = (typeof INVOICE_RUN_STATES)[number];

export const invoiceRunMachine = defineStateMachine<InvoiceRunState>('invoice_run', {
  previewed: ['posting', 'discarded'],
  awaiting_approval: ['posting', 'discarded'],
  posting: ['posted', 'failed'],
  failed: ['posting'],
  posted: [],
  discarded: [],
});

/** Item states: a ready account is posted or skipped at post time; an exception never posts (BIL-05). */
export const RUN_ITEM_STATES = ['ready', 'posted', 'skipped', 'exception'] as const;
export type RunItemState = (typeof RUN_ITEM_STATES)[number];

export const runItemMachine = defineStateMachine<RunItemState>('invoice_run_item', {
  // A3: the poster marks a ready item an exception when one item is refused deterministically (the run continues).
  ready: ['posted', 'skipped', 'exception'],
  posted: [],
  skipped: [],
  exception: [],
});

/** NFR-02 / OQ-81: the batch the worker posts in by default and the limits of a stored batch size. */
export const DEFAULT_RUN_BATCH_SIZE = 100;
export const MAX_RUN_BATCH_SIZE = 1000;

/** Stable codes of an exception (the account is listed, never silently dropped) and of a skip. */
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
  // PRK-09 (OQ-76): parking billed separately but its flag is off, or its charge head or rate is not configured.
  'PARKING_FLAG_OFF',
  'PARKING_NOT_CONFIGURED',
] as const;
export type RunExceptionCode = (typeof RUN_EXCEPTION_CODES)[number];
// OQ-88: a member under the property default who is the primary occupant of a unit billed in the same run is skipped, since
// that unit's account bills the occupant (an individual member assignment is never skipped for this).
export const RUN_SKIP_CODES = [
  'ALREADY_INVOICED',
  'VACANT_SKIPPED',
  'UNIT_BLOCKED',
  'UNIT_NOT_BILLABLE',
  'MEMBER_IS_OCCUPANT',
] as const;
export type RunSkipCode = (typeof RUN_SKIP_CODES)[number];
export const RUN_WARNING_CODES = ['VACANT_UNIT', 'LINE_AMOUNT_ZERO'] as const;

/** C9: the codes a run item may carry, the exceptions, the skips and the poster's own refusals (mirrored in migration 0034). */
export const RUN_POSTER_CODES = ['TAX_REGISTRATION_REQUIRED', 'UNIT_NOT_FOUND'] as const;
export const RUN_ITEM_CODES = [...RUN_EXCEPTION_CODES, ...RUN_SKIP_CODES, ...RUN_POSTER_CODES] as const;

/** The subject of a preview: a unit (its facts are published by property-registry) or a billable member. */
export type RunSubject =
  { readonly kind: 'unit'; readonly unit: PlanUnit } | { readonly kind: 'member'; readonly memberId: string };

/** The resolution of the subject's plan (resolution.ts); a subject with no plan is an exception. */
export type RunResolution =
  | { readonly ok: true; readonly feePlanId: string; readonly feePlanVersion: number }
  | { readonly ok: false; readonly code: 'NO_FEE_PLAN' };

/** The values of a charge head that the invoice snapshots (BIL-01, M5). */
export interface HeadValues {
  readonly chargeHeadId: string;
  readonly taxRateBp: bigint;
  readonly hsnSac: string | null;
  readonly ledgerCode: string | null;
  readonly allocationPriority: number;
}

export interface PreviewAccountInput {
  readonly subject: RunSubject;
  readonly resolution: RunResolution;
  readonly planCycle: Cycle;
  readonly propertyCycle: Cycle;
  readonly lines: readonly PlanLineInput[];
  readonly heads: ReadonlyMap<string, HeadValues>;
  /** BR-BIL-01: an account already invoiced for this plan and period is skipped, never invoiced twice. */
  readonly alreadyInvoiced: boolean;
  readonly roundOffEnabled: boolean;
  readonly vacant: boolean;
  readonly skipVacantUnits: boolean;
  /** BIL-14 (OQ-75): the occupied days of a move-in inside the period over the days of the period; absent = the whole cycle. */
  readonly proRata?: { readonly occupiedDays: number; readonly daysInCycle: number };
  /** PRK-09 (OQ-76): the parking billing of the flat (see `parkingBilling`); absent = nothing to add. */
  readonly parking?: ParkingBilling;
}

/** PRK-09: what the parking of a flat adds to its account: nothing, one fixed line per allotted space, or an exception. */
export type ParkingBilling =
  | { readonly kind: 'none' }
  | { readonly kind: 'lines'; readonly lines: readonly PlanLineInput[] }
  | { readonly kind: 'exception'; readonly code: 'PARKING_FLAG_OFF' | 'PARKING_NOT_CONFIGURED' };

/**
 * PRK-09 / OQ-76 (pure): parking included in the plan adds no line. Separate: one line per allotted space at the configured
 * charge head and rate per cycle; with `prk.billing` off, or no head or rate configured, the account is an exception (never
 * billed without the line, never a silent drop).
 */
export function parkingBilling(input: {
  readonly separate: boolean;
  readonly flagOn: boolean;
  readonly spaceCount: number;
  /** R5: the display label of each allotted space (its code), in line order; a line reads "Parking space <label>". */
  readonly spaceLabels?: readonly string[];
  readonly chargeHeadId: string | null;
  readonly rateMinor: bigint | null;
}): ParkingBilling {
  if (!input.separate || input.spaceCount === 0) return { kind: 'none' };
  if (!input.flagOn) return { kind: 'exception', code: 'PARKING_FLAG_OFF' };
  if (input.chargeHeadId === null || input.rateMinor === null)
    return { kind: 'exception', code: 'PARKING_NOT_CONFIGURED' };
  return {
    kind: 'lines',
    lines: Array.from({ length: input.spaceCount }, (_, i) => ({
      kind: 'fixed' as const,
      chargeHeadId: input.chargeHeadId as string,
      amountMinor: input.rateMinor as bigint,
      ...(input.spaceLabels !== undefined ? { label: `Parking space ${input.spaceLabels[i] ?? String(i + 1)}` } : {}),
    })),
  };
}

export interface PreviewLine {
  readonly chargeHeadId: string;
  readonly kind: 'charge';
  readonly amountMinor: bigint;
  readonly taxRateBp: bigint;
  readonly taxMinor: bigint;
  readonly cgstMinor: bigint;
  readonly sgstMinor: bigint;
  /** R5: the line's own description when the priced line names one (a parking line names its space); absent otherwise. */
  readonly label?: string;
}

export interface PreviewAccountResult {
  readonly state: 'ready' | 'exception' | 'skipped';
  readonly code: RunExceptionCode | RunSkipCode | null;
  readonly warnings: readonly string[];
  readonly lines: readonly PreviewLine[];
  readonly subtotalMinor: bigint;
  readonly taxMinor: bigint;
  readonly roundOffMinor: bigint;
  readonly totalMinor: bigint;
}

const EMPTY = { lines: [], subtotalMinor: 0n, taxMinor: 0n, roundOffMinor: 0n, totalMinor: 0n } as const;
const exception = (code: RunExceptionCode, warnings: string[] = []): PreviewAccountResult => ({
  state: 'exception',
  code,
  warnings,
  ...EMPTY,
});
const skipped = (code: RunSkipCode): PreviewAccountResult => ({ state: 'skipped', code, warnings: [], ...EMPTY });

const exceptionOfDomainCode = (code: string): RunExceptionCode => {
  switch (code) {
    case 'NO_APPLICABLE_LINE':
    case 'LINE_NEEDS_UNIT':
    case 'NO_AREA':
    case 'UNIT_OF_MEASURE_MISMATCH':
    case 'AMOUNT_OUT_OF_RANGE':
      return code;
    default:
      return 'ZERO_TOTAL';
  }
};

/**
 * BIL-05 / BR-BIL-02 / BR-BIL-04 / OQ-63 / OQ-72 (pure): the preview of one account. Order: a vacant unit skipped by the
 * setting (skip, BR-BIL-04; before any plan is looked up, C5); no plan (exception); already invoiced for this plan and
 * period (skip, BR-BIL-01); plan cycle not the property's (exception, OQ-63); then the lines priced, taxed and totalled,
 * and every failure as its exception.
 */
export function previewAccount(input: PreviewAccountInput): PreviewAccountResult {
  if (input.vacant && input.skipVacantUnits) return skipped('VACANT_SKIPPED');
  if (!input.resolution.ok) return exception('NO_FEE_PLAN');
  if (input.alreadyInvoiced) return skipped('ALREADY_INVOICED');
  if (input.planCycle !== input.propertyCycle) return exception('PLAN_CYCLE_MISMATCH');
  // PRK-09: a parking exception is the account's exception; a parking line joins the plan's lines before pricing.
  if (input.parking?.kind === 'exception') return exception(input.parking.code);
  const planLines = input.parking?.kind === 'lines' ? [...input.lines, ...input.parking.lines] : input.lines;
  const subject =
    input.subject.kind === 'unit'
      ? ({ kind: 'unit', unit: input.subject.unit } as const)
      : ({ kind: 'member' } as const);
  const priced = planAmounts(planLines, subject);
  if (!priced.ok) return exception(exceptionOfDomainCode(priced.error.code));
  const warnings: string[] = priced.value.warnings.map((w) => w.code);
  if (input.vacant) warnings.push('VACANT_UNIT');
  // BIL-14: every recurring line is pro-rated (OQ-75); a line that rounds to zero is dropped with its warning, as a zero line is.
  const amounts = priced.value.lines.flatMap((p) => {
    const amountMinor = input.proRata
      ? proRataMinor(p.amountMinor, input.proRata.occupiedDays, input.proRata.daysInCycle)
      : p.amountMinor;
    if (amountMinor === 0n) {
      warnings.push('LINE_AMOUNT_ZERO');
      return [];
    }
    return [{ ...p, amountMinor }];
  });
  if (amounts.length === 0) return exception('ZERO_TOTAL', warnings);
  const taxable: { chargeHeadId: string; amountMinor: bigint; taxRateBp: bigint; label?: string }[] = [];
  for (const p of amounts) {
    const line = planLines[p.index];
    const head = line ? input.heads.get(line.chargeHeadId) : undefined;
    if (!line || !head) return exception('CHARGE_HEAD_MISSING', warnings);
    if (head.ledgerCode === null) return exception('LEDGER_CODE_MISSING', warnings);
    taxable.push({
      chargeHeadId: head.chargeHeadId,
      amountMinor: p.amountMinor,
      taxRateBp: head.taxRateBp,
      ...(line.kind === 'fixed' && line.label !== undefined ? { label: line.label } : {}),
    });
  }
  const totals = invoiceTotals(taxable, input.roundOffEnabled);
  if (!totals.ok) return exception(exceptionOfDomainCode(totals.error.code), warnings);
  const lines: PreviewLine[] = totals.value.lines.map((l: ComputedLine, i) => ({
    chargeHeadId: taxable[i]?.chargeHeadId ?? '',
    kind: 'charge',
    amountMinor: l.amountMinor,
    taxRateBp: l.taxRateBp,
    taxMinor: l.taxMinor,
    cgstMinor: l.cgstMinor,
    sgstMinor: l.sgstMinor,
    ...(taxable[i]?.label !== undefined ? { label: taxable[i]?.label } : {}),
  }));
  return {
    state: 'ready',
    code: null,
    warnings,
    lines,
    subtotalMinor: totals.value.subtotalMinor,
    taxMinor: totals.value.taxMinor,
    roundOffMinor: totals.value.roundOffMinor,
    totalMinor: totals.value.totalMinor,
  };
}

/** BR-BIL-04 / BR-PRK-08: the billing rule of one unit before any plan is resolved. Blocked wins, then parking, then vacant. */
export function unitBillingRule(
  unit: { readonly status: 'occupied' | 'vacant' | 'blocked'; readonly isParkingSpace: boolean },
  skipVacantUnits: boolean,
): 'blocked' | 'parking' | 'vacant_skipped' | 'billable' {
  if (unit.status === 'blocked') return 'blocked';
  if (unit.isParkingSpace) return 'parking';
  if (unit.status === 'vacant' && skipVacantUnits) return 'vacant_skipped';
  return 'billable';
}

export interface AssignmentFact {
  readonly id: string;
  readonly feePlanId: string;
  readonly targetType: AssignmentTarget;
  readonly targetId: string;
}

/** m11: assignments whose target the property no longer holds. They are reported as findings, never dropped. */
export function danglingAssignments(
  assignments: readonly AssignmentFact[],
  known: Readonly<Record<AssignmentTarget, ReadonlySet<string>>>,
): { assignmentId: string; targetType: AssignmentTarget; targetId: string }[] {
  return assignments
    .filter((a) => !known[a.targetType].has(a.targetId))
    .map((a) => ({ assignmentId: a.id, targetType: a.targetType, targetId: a.targetId }));
}

/** The content of one account as the snapshot hashes it (never line ids, OQ-66, M5). */
export interface RunItemSnapshot {
  readonly subjectKey: string;
  /** A6: the primary occupant of the unit at the preview (a member id, never a name); null for a member or a vacant unit. */
  readonly occupantMemberId: string | null;
  /** A6: the parking spaces allotted to the unit at the preview (space unit ids). */
  readonly parkingSpaceIds: readonly string[];
  readonly feePlanId: string;
  readonly feePlanVersion: number;
  readonly headValues: readonly HeadValues[];
  readonly lines: readonly {
    readonly chargeHeadId: string;
    readonly kind: 'charge' | 'round_off';
    readonly amountMinor: bigint;
    readonly taxRateBp: bigint;
    readonly taxMinor: bigint;
  }[];
  readonly totalMinor: bigint;
  /** BIL-14: the move-in day the lines were pro-rated from (YYYY-MM-DD); absent when the item is not pro-rated. */
  readonly occupancyStart?: string;
}

/**
 * BIL-05 / OQ-66 (pure): the text a snapshot hash is computed from. Items are ordered by subject, keys are written in a
 * fixed order and money is written as digit strings, so the same content always gives the same text.
 */
export function runSnapshotText(items: readonly RunItemSnapshot[]): string {
  const ordered = [...items].sort((a, b) => (a.subjectKey < b.subjectKey ? -1 : a.subjectKey > b.subjectKey ? 1 : 0));
  return JSON.stringify(
    ordered.map((i) => ({
      subjectKey: i.subjectKey,
      occupantMemberId: i.occupantMemberId,
      parkingSpaceIds: [...i.parkingSpaceIds].sort(),
      feePlanId: i.feePlanId,
      feePlanVersion: i.feePlanVersion,
      headValues: [...i.headValues]
        .sort((a, b) => (a.chargeHeadId < b.chargeHeadId ? -1 : a.chargeHeadId > b.chargeHeadId ? 1 : 0))
        .map((h) => [h.chargeHeadId, h.taxRateBp.toString(), h.hsnSac, h.ledgerCode, h.allocationPriority]),
      lines: i.lines.map((l) => [
        l.chargeHeadId,
        l.kind,
        l.amountMinor.toString(),
        l.taxRateBp.toString(),
        l.taxMinor.toString(),
      ]),
      totalMinor: i.totalMinor.toString(),
      // BIL-14: written only when the item is pro-rated, so the content of every other item hashes as it did before slice 9.
      ...(i.occupancyStart !== undefined ? { occupancyStart: i.occupancyStart } : {}),
    })),
  );
}

/** NFR-02: the items split in batches of the stored size (1 to 1000, OQ-81). */
export function batchesOf<T>(items: readonly T[], size: number): T[][] {
  if (!Number.isInteger(size) || size < 1 || size > MAX_RUN_BATCH_SIZE)
    throw new RangeError(`batch size must be a whole number from 1 to ${MAX_RUN_BATCH_SIZE}`);
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
