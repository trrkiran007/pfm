import {
  abort,
  abortable,
  appError,
  AppErrorCodes,
  auditBy,
  isContention,
  idempotentWrite,
  notFoundLogged,
  UseCaseAbort,
  type IdempotentResponse,
  type Page,
  type PageRequest,
  type RequestMeta,
} from '@propsquare/application-kernel';
import {
  billingPeriodContaining,
  daysInPeriod,
  memberMoveInOf,
  occupiedDaysInPeriod,
  parkingBilling,
  unitMoveInOf,
  danglingAssignments,
  DEFAULT_BILLING_SETTINGS,
  dueDateFor,
  invoiceRunMachine,
  runItemMachine,
  previewAccount,
  ReceivablesErrorCodes,
  resolvePlans,
  runSnapshotText,
  unitBillingRule,
  type AssignmentRecord,
  type BillingSettings,
  type HeadValues,
  type PlanLineInput,
  type PreviewAccountResult,
  type ResolutionSubject,
  type RunItemSnapshot,
  type RunResolution,
} from '@propsquare/domain-receivables';
import {
  addDays,
  domainError,
  err,
  localDateInZone,
  ok,
  type Actor,
  type DomainError,
  type LocalDate,
  type Result,
} from '@propsquare/shared-kernel';
import { auditDenialAfter, enter } from './access';
import { toMinor, type InvoiceRunDto, type InvoiceRunItemDto } from './dto';
import { enterPostingGate, postInvoices, type PostingContext, type PostingDraft } from './posting';
import type { ValidInvoiceLine } from './invoice-input';
import { billToOf, type BillTarget } from './posting-plan';
import {
  INVOICE_RUN_AWAITING_APPROVAL,
  INVOICE_RUN_FAILED,
  INVOICE_RUN_POSTED,
  INVOICE_RUN_POST_REQUESTED,
} from './events';
import type {
  AccountParty,
  BillingParties,
  MoveInFact,
  BillingFlag,
  ChargeHeadRow,
  FeePlanLineRow,
  FeePlanRow,
  InvoiceRunFilter,
  InvoiceRunItemRow,
  InvoiceRunRow,
  InvoiceRunStateName,
  MemberRef,
  ParkingBillingRow,
  R,
  ReceivablesDeps,
  ReceivablesTx,
  RunAdHocLine,
  RunItemPayload,
  RunItemStateName,
  UnitRef,
} from './ports';

/**
 * I4 slice 5 (BIL-05, BIL-08, BR-BIL-01 to 04, OQ-66, NFR-02). A run is previewed first: nothing financial is written.
 * The post reads the planning facts again on the posting day and refuses with PREVIEW_STALE when their content changed.
 * The worker then posts the ready items in batches, one transaction each, through the posting engine (ADR-0015 order);
 * a crash resumes from the unposted items with the stored content. A run's issue and due dates are fixed at post.
 */

/** The consumer name the run poster records in the inbox (ADR-0006). */
export const RUN_POSTER_CONSUMER = 'receivables.invoice-run-poster';

/** A7: the stable failure reason of a run whose property was archived while it was posting (ORG-07). */
const PROPERTY_ARCHIVED_CODE = 'PROPERTY_ARCHIVED';

/** Upper bound of a bulk run's targets and of one page read for the planning (NFR-02). */
const MAX_TARGETS = 5000;
const MAX_LINES = 50;

export interface RunTargetInput {
  readonly kind: 'unit' | 'member';
  readonly id: string;
}

export interface RunLineInput {
  readonly chargeHeadId: string;
  readonly amountMinor: bigint;
  readonly description: string | null;
}

/** The validated input of a preview (the controller parses the transport shape). */
export type RunPreviewInput =
  | { readonly kind: 'recurring'; readonly period: LocalDate | null }
  | { readonly kind: 'ad_hoc'; readonly targets: readonly RunTargetInput[]; readonly lines: readonly RunLineInput[] };

const zero = 0n;
/** BR-MNY-01: the largest paise amount a JSON number and a bigint column both carry (2^53-1). */
const MAX_MONEY_PAISE = BigInt(Number.MAX_SAFE_INTEGER);
const subjectKeyOf = (kind: 'unit' | 'member', id: string): string => `${kind}:${id}`;

/** The API view of a stored run. */
export const runView = (r: InvoiceRunRow, dangling?: InvoiceRunDto['dangling']): InvoiceRunDto => ({
  id: r.id,
  propertyId: r.propertyId,
  kind: r.kind,
  state: r.state,
  periodStart: r.periodStart,
  periodEnd: r.periodEnd,
  cycle: r.cycle,
  issueDate: r.issueDate,
  dueDate: r.dueDate,
  batchSize: r.batchSize,
  snapshotHash: r.snapshotHash,
  counts: {
    items: r.itemCount,
    ready: r.readyCount,
    posted: r.postedCount,
    skipped: r.skippedCount,
    exception: r.exceptionCount,
  },
  currency: 'INR',
  totalMinor: toMinor(r.totalMinor),
  postedTotalMinor: toMinor(r.postedTotalMinor),
  failureCode: r.failureCode,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
  version: r.version,
  ...(dangling ? { dangling } : {}),
});

/** The API view of a stored item. */
export const runItemView = (i: InvoiceRunItemRow): InvoiceRunItemDto => ({
  id: i.id,
  position: i.position,
  subjectKind: i.subjectKind,
  subjectId: i.subjectId,
  accountId: i.accountId,
  state: i.state,
  code: i.code,
  warnings: [...i.warnings],
  feePlanId: i.feePlanId,
  feePlanVersion: i.feePlanVersion,
  totalMinor: toMinor(i.totalMinor),
  invoiceId: i.invoiceId,
});

/** One item as the planning decided it, before it is stored. */
interface PlannedItem {
  readonly subjectKind: 'unit' | 'member';
  readonly subjectId: string;
  readonly state: RunItemStateName;
  readonly code: string | null;
  readonly warnings: readonly string[];
  readonly feePlanId: string | null;
  readonly feePlanVersion: number | null;
  readonly payload: RunItemPayload | null;
  readonly totalMinor: bigint;
  /** The hashed content of a ready item (no line id, no name, OQ-66); null for an item that holds no content. */
  readonly content: RunItemSnapshot | null;
}

/** BIL-14 / PRK-09: the flags of the run, read before the transaction (a flag off is never a change of the run's rules). */
export interface RunFlags {
  readonly proRata: boolean;
  readonly parking: boolean;
}

/** The planning facts of one moment, read in one REPEATABLE READ transaction (m1). */
export interface PlanningFacts {
  /** BIL-14 / PRK-09: the flags the run is planned with; absent means both off (a run planned before slice 9's facts). */
  readonly flags?: RunFlags;
  /** BIL-14 (OQ-75): the move-in day of each unit (its primary occupancy starting in the period) and of each member. */
  readonly unitMoveIn?: ReadonlyMap<string, LocalDate>;
  readonly memberMoveIn?: ReadonlyMap<string, LocalDate>;
  /** PRK-09 / OQ-76: the parking charge of the property (null when no terms are stored). */
  readonly parkingTerms?: { readonly chargeHeadId: string | null; readonly rateMinor: bigint | null } | null;
  /** A6: the primary occupant (member id) of each unit, and the allotted parking spaces of each unit, read before the transaction. */
  readonly occupantOf: ReadonlyMap<string, string>;
  readonly allotmentsOf: ReadonlyMap<string, readonly string[]>;
  /** R5: the display label (code) of each allotted space, by space unit id. */
  readonly spaceLabelOf?: ReadonlyMap<string, string>;
  readonly labelOf: ReadonlyMap<string, string>;
  readonly settings: BillingSettings;
  readonly period: { readonly start: LocalDate; readonly end: LocalDate } | null;
  readonly heads: ReadonlyMap<string, ChargeHeadRow>;
  readonly headValues: ReadonlyMap<string, HeadValues>;
  readonly plans: ReadonlyMap<string, FeePlanRow>;
  readonly lines: ReadonlyMap<string, readonly PlanLineInput[]>;
  readonly assignments: readonly AssignmentRecord[];
  readonly assignmentRows: readonly AssignmentRecord[];
  readonly accountOf: ReadonlyMap<string, string>;
  readonly invoiced: ReadonlySet<string>;
}

/** The result of planning one moment: the items, the snapshot hash and the dangling assignments (m11). */
interface Planning {
  readonly settings: BillingSettings;
  readonly period: { readonly start: LocalDate; readonly end: LocalDate } | null;
  readonly items: readonly PlannedItem[];
  readonly hash: string;
  readonly dangling: ReturnType<typeof danglingAssignments>;
}

const headValuesOf = (h: ChargeHeadRow): HeadValues => ({
  chargeHeadId: h.id,
  taxRateBp: BigInt(h.taxRateBp),
  hsnSac: h.hsnSac,
  ledgerCode: h.ledgerCode,
  allocationPriority: h.allocationPriority,
});

/** A stored plan line as the domain prices it; a row missing its amount or unit is no line (a stored plan has them all). */
function lineInputOf(l: FeePlanLineRow): PlanLineInput | null {
  switch (l.kind) {
    case 'fixed':
      return l.amountMinor === null
        ? null
        : { kind: 'fixed', chargeHeadId: l.chargeHeadId, amountMinor: l.amountMinor };
    case 'per_area':
      return l.ratePerUnitMinor === null || l.rateUom === null
        ? null
        : { kind: 'per_area', chargeHeadId: l.chargeHeadId, ratePerUnitMinor: l.ratePerUnitMinor, rateUom: l.rateUom };
    case 'per_unit_type':
      return l.amountMinor === null || l.unitTypeId === null
        ? null
        : { kind: 'per_unit_type', chargeHeadId: l.chargeHeadId, unitTypeId: l.unitTypeId, amountMinor: l.amountMinor };
  }
}

/** The stored content of a ready item: money as digit strings, the head values it used, the totals (no name, no line id). */
function payloadOf(
  result: PreviewAccountResult,
  heads: ReadonlyMap<string, ChargeHeadRow>,
  descriptions: ReadonlyMap<string, string>,
  facts: SubjectFacts,
): RunItemPayload {
  const used = [...new Set(result.lines.map((l) => l.chargeHeadId))];
  return {
    occupantMemberId: facts.occupantMemberId,
    parkingSpaceIds: [...facts.parkingSpaceIds],
    unitLabel: facts.unitLabel,
    ...(facts.occupancyStart !== undefined ? { occupancyStart: facts.occupancyStart } : {}),
    lines: result.lines.map((l) => ({
      chargeHeadId: l.chargeHeadId,
      // C6: an omitted description (the field is optional) is the charge head's name, never an empty line. R5: a parking line
      // names its space, and a pro-rated line states the days it bills.
      description: `${l.label ?? (descriptions.get(l.chargeHeadId) || heads.get(l.chargeHeadId)?.name || '')}${
        facts.daysNote ? ` (${facts.daysNote})` : ''
      }`,
      hsnSac: heads.get(l.chargeHeadId)?.hsnSac ?? null,
      taxRateBp: l.taxRateBp.toString(),
      amountMinor: l.amountMinor.toString(),
      taxMinor: l.taxMinor.toString(),
      cgstMinor: l.cgstMinor.toString(),
      sgstMinor: l.sgstMinor.toString(),
    })),
    headValues: used.flatMap((id) => {
      const h = heads.get(id);
      return h
        ? [
            {
              chargeHeadId: id,
              taxRateBp: BigInt(h.taxRateBp).toString(),
              hsnSac: h.hsnSac,
              ledgerCode: h.ledgerCode,
              allocationPriority: h.allocationPriority,
            },
          ]
        : [];
    }),
    roundOffMinor: result.roundOffMinor.toString(),
    subtotalMinor: result.subtotalMinor.toString(),
    taxMinor: result.taxMinor.toString(),
    totalMinor: result.totalMinor.toString(),
  };
}

/** The content of a ready item as the snapshot hashes it: the plan version, the head values, the lines and the total. */
function contentOf(
  subjectKey: string,
  feePlanId: string,
  feePlanVersion: number,
  result: PreviewAccountResult,
  headValues: ReadonlyMap<string, HeadValues>,
  facts: SubjectFacts,
): RunItemSnapshot {
  return {
    subjectKey,
    ...(facts.occupancyStart !== undefined ? { occupancyStart: facts.occupancyStart } : {}),
    occupantMemberId: facts.occupantMemberId,
    parkingSpaceIds: [...facts.parkingSpaceIds],
    feePlanId,
    feePlanVersion,
    headValues: [...new Set(result.lines.map((l) => l.chargeHeadId))].flatMap((id) => {
      const h = headValues.get(id);
      return h ? [h] : [];
    }),
    lines: result.lines.map((l) => ({
      chargeHeadId: l.chargeHeadId,
      kind: 'charge' as const,
      amountMinor: l.amountMinor,
      taxRateBp: l.taxRateBp,
      taxMinor: l.taxMinor,
    })),
    totalMinor: result.totalMinor,
  };
}

const plannedWith = (
  subjectKind: 'unit' | 'member',
  subjectId: string,
  state: RunItemStateName,
  code: string | null,
  extra: Partial<PlannedItem> = {},
): PlannedItem => ({
  subjectKind,
  subjectId,
  state,
  code,
  warnings: [],
  feePlanId: null,
  feePlanVersion: null,
  payload: null,
  totalMinor: zero,
  content: null,
  ...extra,
});

/** Maps one domain preview into the stored item form: a ready item carries its content, the others their code. */
function fromPreview(
  kind: 'unit' | 'member',
  id: string,
  result: PreviewAccountResult,
  heads: ReadonlyMap<string, ChargeHeadRow>,
  headValues: ReadonlyMap<string, HeadValues>,
  descriptions: ReadonlyMap<string, string>,
  feePlan: { readonly id: string; readonly version: number } | null,
  key: string,
  facts: SubjectFacts,
): PlannedItem {
  if (result.state !== 'ready')
    return plannedWith(kind, id, result.state, result.code, { warnings: [...result.warnings] });
  const planId = feePlan?.id ?? 'ad-hoc';
  const planVersion = feePlan?.version ?? 0;
  return plannedWith(kind, id, 'ready', null, {
    warnings: [...result.warnings],
    feePlanId: feePlan?.id ?? null,
    feePlanVersion: feePlan?.version ?? null,
    payload: payloadOf(result, heads, descriptions, facts),
    totalMinor: result.totalMinor,
    content: contentOf(key, planId, planVersion, result, headValues, facts),
  });
}

/** A6 (CLAUDE.md section 5): what the preview reads about a subject beyond its plan: the occupant and the parking spaces. */
interface SubjectFacts {
  /** The primary occupant of the unit (a member id); null for a member, a vacant unit or none read. */
  readonly occupantMemberId: string | null;
  /** The parking spaces allotted to the unit (space unit ids). */
  readonly parkingSpaceIds: readonly string[];
  /** BIL-07 / BR-BIL-03: the unit code at the read (null for a member). */
  readonly unitLabel: string | null;
  /** BIL-14: the move-in day the item is pro-rated from; absent when it is not pro-rated. */
  readonly occupancyStart?: LocalDate;
  /** R5: the days a pro-rated item bills, for its line descriptions ("12 of 30 days"); absent when not pro-rated. */
  readonly daysNote?: string;
}
const NO_SUBJECT_FACTS: SubjectFacts = { occupantMemberId: null, parkingSpaceIds: [], unitLabel: null };
const subjectFactsOf = (f: PlanningFacts, unitId: string): SubjectFacts => ({
  occupantMemberId: f.occupantOf.get(unitId) ?? null,
  parkingSpaceIds: f.allotmentsOf.get(unitId) ?? [],
  unitLabel: f.labelOf.get(unitId) ?? null,
});

/**
 * OQ-88 (pure): the primary occupants of the units this run bills, that is the units whose item is ready on billable content.
 * A unit that is skipped or an exception bills nobody, so its occupant stays billable under the property default.
 */
function billedOccupantsOf(
  units: readonly UnitRef[],
  unitItems: readonly PlannedItem[],
  occupantOf: ReadonlyMap<string, string>,
): ReadonlySet<string> {
  const out = new Set<string>();
  units.forEach((u, i) => {
    const occupant = occupantOf.get(u.id);
    if (occupant !== undefined && unitItems[i]?.state === 'ready') out.add(occupant);
  });
  return out;
}

/**
 * R2 (BIL-05, OQ-64, pure, given the facts): the items of the billable members of a recurring run. A member is priced by its
 * own plan (an individual assignment, then the property default for members); a member plan's per-area or per-unit-type
 * line is LINE_NEEDS_UNIT, a fixed line prices the member (Slice 4 rule). A member with neither an individual assignment nor
 * the property default is not a run subject: no item and no exception (OQ-95, owner ruling 2026-11-25).
 */
export function planRecurringMembers(
  members: readonly MemberRef[],
  f: PlanningFacts,
  billedOccupants: ReadonlySet<string>,
): PlannedItem[] {
  const subjects: ResolutionSubject[] = members.map((m) => ({ kind: 'member', memberId: m.id }));
  const resolved = resolvePlans(subjects, f.assignments);
  return members.flatMap((m): PlannedItem[] => {
    const key = subjectKeyOf('member', m.id);
    const r = resolved.get(key);
    // OQ-95: no assignment of any kind applies to this member, so it is not a subject of the run.
    if (r === undefined || !r.ok) return [];
    // OQ-88 (owner ruling): the property default does not bill a member who is the primary occupant of a unit billed in this
    // run, since that unit's account bills the occupant; an individual member assignment always bills the member.
    if (r.source === 'property_default' && billedOccupants.has(m.id))
      return [plannedWith('member', m.id, 'skipped', 'MEMBER_IS_OCCUPANT')];
    const plan = f.plans.get(r.feePlanId);
    const resolution: RunResolution = plan
      ? { ok: true, feePlanId: plan.id, feePlanVersion: plan.version }
      : { ok: false, code: 'NO_FEE_PLAN' };
    const accountId = f.accountOf.get(key) ?? null;
    const alreadyInvoiced = plan !== undefined && accountId !== null && f.invoiced.has(accountId);
    // BIL-14 (OQ-75): a member account is pro-rated for a move-in inside the period.
    const moveIn = f.memberMoveIn?.get(m.id);
    const proRata = proRataFor(f, moveIn);
    const result = previewAccount({
      subject: { kind: 'member', memberId: m.id },
      resolution,
      planCycle: plan?.cycle ?? f.settings.cycle,
      propertyCycle: f.settings.cycle,
      lines: plan ? (f.lines.get(plan.id) ?? []) : [],
      heads: f.headValues,
      alreadyInvoiced,
      roundOffEnabled: f.settings.roundOffEnabled,
      vacant: false,
      skipVacantUnits: f.settings.skipVacantUnits,
      ...(proRata ? { proRata } : {}),
    });
    return [
      fromPreview(
        'member',
        m.id,
        result,
        f.heads,
        f.headValues,
        new Map(),
        plan ? { id: plan.id, version: plan.version } : null,
        key,
        withMoveIn(NO_SUBJECT_FACTS, proRata, moveIn),
      ),
    ];
  });
}

/**
 * BIL-05 / BR-BIL-02 / BR-BIL-04 (pure, given the facts): every item of a recurring run, one per billable unit. A unit is
 * priced by the domain's preview of one account; a blocked unit and a parking space are listed as skipped.
 */
function planRecurring(units: readonly UnitRef[], f: PlanningFacts): PlannedItem[] {
  const subjects: ResolutionSubject[] = units.map((u) => ({
    kind: 'unit',
    unitId: u.id,
    unitTypeId: u.unitTypeId,
    ancestry: u.ancestry,
  }));
  const resolved = resolvePlans(subjects, f.assignments);
  return units.map((u) => {
    const key = subjectKeyOf('unit', u.id);
    const rule = unitBillingRule(u, f.settings.skipVacantUnits);
    if (rule === 'blocked') return plannedWith('unit', u.id, 'skipped', 'UNIT_BLOCKED');
    if (rule === 'parking') return plannedWith('unit', u.id, 'skipped', 'UNIT_NOT_BILLABLE');
    const r = resolved.get(key);
    const plan = r && r.ok ? f.plans.get(r.feePlanId) : undefined;
    const resolution: RunResolution = plan
      ? { ok: true, feePlanId: plan.id, feePlanVersion: plan.version }
      : { ok: false, code: 'NO_FEE_PLAN' };
    const accountId = f.accountOf.get(key) ?? null;
    const alreadyInvoiced = plan !== undefined && accountId !== null && f.invoiced.has(accountId);
    // BIL-14 (OQ-75): a unit is pro-rated only when "skip vacant units" is on (a vacant unit billed in full has no occupied days).
    const moveIn = f.settings.skipVacantUnits ? f.unitMoveIn?.get(u.id) : undefined;
    const proRata = proRataFor(f, moveIn);
    // PRK-09 (OQ-76): the parking of the flat, one line per allotted space when it is billed separately.
    const parking = parkingBilling({
      separate: !f.settings.parkingIncluded,
      flagOn: f.flags?.parking === true,
      spaceCount: (f.allotmentsOf.get(u.id) ?? []).length,
      spaceLabels: (f.allotmentsOf.get(u.id) ?? []).map((id, i) => f.spaceLabelOf?.get(id) ?? String(i + 1)),
      chargeHeadId: f.parkingTerms?.chargeHeadId ?? null,
      rateMinor: f.parkingTerms?.rateMinor ?? null,
    });
    const result = previewAccount({
      subject: { kind: 'unit', unit: { unitTypeId: u.unitTypeId, areaX100: u.areaX100, areaUom: u.areaUom } },
      resolution,
      planCycle: plan?.cycle ?? f.settings.cycle,
      propertyCycle: f.settings.cycle,
      lines: plan ? (f.lines.get(plan.id) ?? []) : [],
      heads: f.headValues,
      alreadyInvoiced,
      roundOffEnabled: f.settings.roundOffEnabled,
      vacant: u.status === 'vacant',
      skipVacantUnits: f.settings.skipVacantUnits,
      ...(proRata ? { proRata } : {}),
      ...(parking.kind === 'none' ? {} : { parking }),
    });
    return fromPreview(
      'unit',
      u.id,
      result,
      f.heads,
      f.headValues,
      new Map(),
      plan ? { id: plan.id, version: plan.version } : null,
      key,
      withMoveIn(subjectFactsOf(f, u.id), proRata, moveIn),
    );
  });
}

/**
 * BIL-08 (pure, given the facts): the bulk ad-hoc subjects with the run's fixed lines (any charge head of the property). A
 * blocked unit and a parking space are exceptions here, each named by its code (BR-BIL-04, BR-PRK-08).
 */
function planAdHoc(
  targets: readonly RunTargetInput[],
  units: ReadonlyMap<string, UnitRef>,
  lines: readonly RunLineInput[],
  f: PlanningFacts,
): PlannedItem[] {
  const pricing: PlanLineInput[] = lines.map((l) => ({
    kind: 'fixed',
    chargeHeadId: l.chargeHeadId,
    amountMinor: l.amountMinor,
  }));
  const descriptions = new Map(lines.map((l) => [l.chargeHeadId, l.description ?? ''] as const));
  return targets.map((t) => {
    const key = subjectKeyOf(t.kind, t.id);
    if (t.kind === 'member') {
      const result = previewAccount({
        subject: { kind: 'member', memberId: t.id },
        resolution: { ok: true, feePlanId: 'ad-hoc', feePlanVersion: 0 },
        planCycle: f.settings.cycle,
        propertyCycle: f.settings.cycle,
        lines: pricing,
        heads: f.headValues,
        alreadyInvoiced: false,
        roundOffEnabled: f.settings.roundOffEnabled,
        vacant: false,
        skipVacantUnits: false,
      });
      return fromPreview('member', t.id, result, f.heads, f.headValues, descriptions, null, key, NO_SUBJECT_FACTS);
    }
    const unit = units.get(t.id);
    // m15: a unit the property does not hold is its own exception code (the request itself answers 404 first, factsOf).
    if (!unit) return plannedWith('unit', t.id, 'exception', 'UNIT_NOT_FOUND');
    const rule = unitBillingRule(unit, false);
    if (rule === 'blocked') return plannedWith('unit', t.id, 'exception', 'UNIT_BLOCKED');
    if (rule === 'parking') return plannedWith('unit', t.id, 'exception', 'UNIT_NOT_BILLABLE');
    const result = previewAccount({
      subject: { kind: 'unit', unit: { unitTypeId: unit.unitTypeId, areaX100: unit.areaX100, areaUom: unit.areaUom } },
      resolution: { ok: true, feePlanId: 'ad-hoc', feePlanVersion: 0 },
      planCycle: f.settings.cycle,
      propertyCycle: f.settings.cycle,
      lines: pricing,
      heads: f.headValues,
      alreadyInvoiced: false,
      roundOffEnabled: f.settings.roundOffEnabled,
      vacant: unit.status === 'vacant',
      skipVacantUnits: false,
    });
    return fromPreview('unit', t.id, result, f.heads, f.headValues, descriptions, null, key, subjectFactsOf(f, t.id));
  });
}

/**
 * OQ-66: the snapshot hash of a run. It covers every item's decision, every ready item's content and the settings that change
 * a total (cycle, round-off, due offset, vacant rule). It never covers a line id or a name.
 */
function snapshotHashOf(
  items: readonly PlannedItem[],
  settings: BillingSettings,
  digest: (text: string) => string,
): string {
  const contents = items.flatMap((i) => (i.content ? [i.content] : []));
  const decisions = items
    .map((i) => `${subjectKeyOf(i.subjectKind, i.subjectId)}:${i.state}:${i.code ?? ''}`)
    .sort()
    .join('\n');
  const settingsText = JSON.stringify({
    cycle: settings.cycle,
    roundOff: settings.roundOffEnabled,
    dueOffsetDays: settings.dueOffsetDays,
    skipVacant: settings.skipVacantUnits,
  });
  return digest(`${runSnapshotText(contents)}\n${decisions}\n${settingsText}`);
}

const itemHashOf = (item: PlannedItem, digest: (text: string) => string): string =>
  digest(
    item.content
      ? runSnapshotText([item.content])
      : `${item.state}|${item.code ?? ''}|${item.subjectKind}:${item.subjectId}`,
  );

/**
 * BIL-14 / OQ-75 (pure): the pro-rata starts of the units and members of a run, decided by the domain's move-in rules: a
 * subject already covered at the period start is not pro-rated; a move-in starts inside the period, not after the run's day.
 */
export function movesOf(
  facts: {
    readonly moveIns: readonly MoveInFact[];
    readonly units: readonly UnitRef[];
    readonly members: readonly MemberRef[];
  },
  period: { readonly start: LocalDate; readonly end: LocalDate } | null,
  today: LocalDate,
): { readonly unitMoveIn: ReadonlyMap<string, LocalDate>; readonly memberMoveIn: ReadonlyMap<string, LocalDate> } {
  const unitMoveIn = new Map<string, LocalDate>();
  const memberMoveIn = new Map<string, LocalDate>();
  if (period === null) return { unitMoveIn, memberMoveIn };
  for (const u of facts.units) {
    const at = unitMoveInOf(facts.moveIns, u.id, period, today);
    if (at !== undefined) unitMoveIn.set(u.id, at);
  }
  for (const m of facts.members) {
    const at = memberMoveInOf(facts.moveIns, m.id, period, today);
    if (at !== undefined) memberMoveIn.set(m.id, at);
  }
  return { unitMoveIn, memberMoveIn };
}

/**
 * BIL-14 (pure): the pro-rata of an item whose move-in is in the period, when the flag and the property setting are on.
 * Undefined otherwise, so the item is priced as before slice 9.
 */
function proRataFor(
  f: PlanningFacts,
  moveIn: LocalDate | undefined,
): { readonly occupiedDays: number; readonly daysInCycle: number } | undefined {
  if (!f.flags?.proRata || !f.settings.proRataEnabled || f.period === null || moveIn === undefined) return undefined;
  return { occupiedDays: occupiedDaysInPeriod(moveIn, f.period), daysInCycle: daysInPeriod(f.period) };
}

/** BIL-14 / BR-BIL-03: the move-in day a pro-rated item stores with its snapshot. */
const withMoveIn = (
  facts: SubjectFacts,
  proRata: { readonly occupiedDays: number; readonly daysInCycle: number } | undefined,
  moveIn: LocalDate | undefined,
): SubjectFacts =>
  proRata && moveIn !== undefined
    ? {
        ...facts,
        occupancyStart: moveIn,
        daysNote: `${proRata.occupiedDays} of ${proRata.daysInCycle} days`,
      }
    : facts;

/** The planning reads of one moment, in one REPEATABLE READ transaction (m1): the rows the rules need, no writes. */
async function readFacts(
  tx: ReceivablesTx,
  subjects: { readonly unitIds: readonly string[]; readonly memberIds: readonly string[] },
  day: LocalDate | null,
): Promise<Omit<PlanningFacts, 'occupantOf' | 'allotmentsOf' | 'labelOf' | 'flags' | 'unitMoveIn' | 'memberMoveIn'>> {
  // The stored settings, or the BRD defaults (CLAUDE.md section 1.12) when the property has never saved any.
  const settings = (await tx.settings.get())?.settings ?? DEFAULT_BILLING_SETTINGS;
  const period = day === null ? null : billingPeriodContaining(day, settings);
  const chargeHeads = await tx.chargeHeads.listLive();
  const heads = new Map(chargeHeads.map((h) => [h.id, h] as const));
  const headValues = new Map(chargeHeads.map((h) => [h.id, headValuesOf(h)] as const));
  const plans = new Map((await tx.feePlans.listLive()).map((p) => [p.id, p] as const));
  const linesByPlan = await tx.feePlans.linesOf([...plans.keys()]);
  const lines = new Map<string, readonly PlanLineInput[]>();
  for (const [planId, rows] of linesByPlan) {
    lines.set(
      planId,
      rows.flatMap((r) => {
        const input = lineInputOf(r);
        return input ? [input] : [];
      }),
    );
  }
  // PRK-09: the parking charge terms, read with the other planning facts (never a second connection).
  const parkingRow: ParkingBillingRow | null = await tx.parkingBilling.get();
  const parkingTerms = parkingRow ? { chargeHeadId: parkingRow.chargeHeadId, rateMinor: parkingRow.rateMinor } : null;
  const assignmentRows = await tx.assignments.listLive();
  const assignments: AssignmentRecord[] = assignmentRows.map((a) => ({
    id: a.id,
    feePlanId: a.feePlanId,
    targetType: a.targetType,
    targetId: a.targetId,
  }));
  const parties: AccountParty[] = [
    ...subjects.unitIds.map((id) => ({ kind: 'unit' as const, id })),
    ...subjects.memberIds.map((id) => ({ kind: 'member' as const, id })),
  ];
  const accountOf = new Map<string, string>();
  for (const a of await tx.accounts.peekParties(parties))
    accountOf.set(a.unitId ? subjectKeyOf('unit', a.unitId) : subjectKeyOf('member', a.memberId ?? ''), a.id);
  // OQ-72 / BR-BIL-01 (C7): an account invoiced for an overlapping period, under any plan, is skipped.
  const invoiced = new Set<string>();
  if (period !== null) {
    for (const row of await tx.invoices.recurringPeriodsOf([...accountOf.values()], period.start, period.end))
      invoiced.add(row.accountId);
  }
  return {
    settings,
    period,
    heads,
    headValues,
    plans,
    lines,
    assignments,
    assignmentRows: assignments,
    accountOf,
    invoiced,
    parkingTerms,
  };
}

/** The subjects a plan reads: the units and members, and for each unit its occupant and parking spaces (A6), read before the transaction. */
interface PlanFacts {
  readonly flags: RunFlags;
  /**
   * BIL-14: the occupancies overlapping a window around the run's day, read before the transaction; null until a plan
   * shows that both the flag and the property's pro-rata setting are on (NFR-02: no extra read otherwise).
   */
  readonly moveIns: readonly MoveInFact[] | null;
  /** BIL-14 / OQ-75: the local day of the run (a move-in starting after it is not one yet). */
  readonly today: LocalDate;
  readonly units: readonly UnitRef[];
  readonly members: readonly MemberRef[];
  readonly occupantOf: ReadonlyMap<string, string>;
  readonly allotmentsOf: ReadonlyMap<string, readonly string[]>;
  /** BIL-07 / BR-BIL-03: the unit code of each unit at this read (copied onto the item payload, never hashed). */
  readonly labelOf: ReadonlyMap<string, string>;
  /** R5: the display label (code) of each allotted space, by space unit id. */
  readonly spaceLabelOf?: ReadonlyMap<string, string>;
}

export class InvoiceRunService {
  constructor(private readonly d: ReceivablesDeps) {}

  /**
   * BIL-14 / NFR-02: plans once without move-ins; only when the flag and the property's stored pro-rata setting are both on
   * does it read the occupancies overlapping a window of a year either side of the run's day (which holds any period of
   * up to 12 months) and plan again with them. A run with pro-rata off keeps its four batched published reads.
   */
  private async planned(
    tenantId: string,
    propertyId: string,
    input: RunPreviewInput,
    day: LocalDate | null,
    facts: PlanFacts,
  ): Promise<Planning> {
    const first = await this.planning(tenantId, propertyId, input, day, facts);
    if (facts.moveIns !== null || input.kind !== 'recurring' || day === null) return first;
    if (!facts.flags.proRata || !first.settings.proRataEnabled) return first;
    const moveIns = await this.d.parties.occupanciesOverlapping(
      tenantId,
      propertyId,
      addDays(day, -366),
      addDays(day, 366),
    );
    return this.planning(tenantId, propertyId, input, day, { ...facts, moveIns });
  }

  /** Plans one moment: the published facts are read before the transaction; the rules and the hash are pure. */
  private async planning(
    tenantId: string,
    propertyId: string,
    input: RunPreviewInput,
    day: LocalDate | null,
    facts: PlanFacts,
  ): Promise<Planning> {
    const unitIds = facts.units.map((u) => u.id);
    const memberIds = facts.members.map((m) => m.id);
    return this.d.uow.snapshot({ tenantId, propertyId }, async (tx) => {
      const read = await readFacts(tx, { unitIds, memberIds }, input.kind === 'recurring' ? day : null);
      const f: PlanningFacts = {
        ...read,
        occupantOf: facts.occupantOf,
        allotmentsOf: facts.allotmentsOf,
        labelOf: facts.labelOf,
        spaceLabelOf: facts.spaceLabelOf,
        flags: facts.flags,
        ...movesOf({ ...facts, moveIns: facts.moveIns ?? [] }, read.period, facts.today),
      };
      // OQ-88: the occupants of the units this run bills, judged on billable content (no prior invoice), so the decision
      // is the same at the preview and at the post and is the one the hash covers.
      const billable: PlanningFacts = { ...f, invoiced: new Set<string>() };
      const billableUnits = input.kind === 'recurring' ? planRecurring(facts.units, billable) : [];
      const billedOccupants = billedOccupantsOf(facts.units, billableUnits, f.occupantOf);
      const items =
        input.kind === 'recurring'
          ? [...planRecurring(facts.units, f), ...planRecurringMembers(facts.members, f, billedOccupants)]
          : planAdHoc(input.targets, new Map(facts.units.map((u) => [u.id, u] as const)), input.lines, f);
      const dangling = danglingAssignments(f.assignmentRows, {
        unit: new Set(unitIds),
        // A4 (M6): the structure nodes of every unit's ancestry, already read with the units (no extra read).
        structure_node: new Set(facts.units.flatMap((u) => [...u.ancestry])),
        unit_type: new Set(facts.units.map((u) => u.unitTypeId)),
        member: new Set(memberIds),
        property_members: new Set([propertyId]),
      });
      return {
        settings: f.settings,
        period: f.period,
        items,
        // The fingerprint covers the billable content, not the invoiced state: an account invoiced for an overlapping period
        // after the preview is skipped at posting, under the lock (BR-BIL-01, OQ-72), so it does not make the preview stale.
        // Interpretation recorded in the fix report (C7 wording on PREVIEW_STALE); the preview's own skips are unchanged.
        hash: snapshotHashOf(
          input.kind === 'recurring'
            ? [...billableUnits, ...planRecurringMembers(facts.members, billable, billedOccupants)]
            : items,
          f.settings,
          this.d.digest,
        ),
        dangling,
      };
    });
  }

  /** The unit and member facts a request names, read before any transaction opens; a target the property lacks is a 404. */
  private async factsOf(
    tenantId: string,
    propertyId: string,
    input: RunPreviewInput,
    day: LocalDate | null,
    today: LocalDate,
  ): Promise<
    ({ readonly ok: true } & PlanFacts) | { readonly ok: false; readonly kind: 'unit' | 'member'; readonly id: string }
  > {
    const flags = await this.runFlags(tenantId);
    // BIL-14: the move-ins are read later, by `planned`, only when the stored settings turn pro-rata on.
    const moveIns = null;
    if (input.kind === 'recurring') {
      // R2 (OQ-64): a recurring run bills the units and the billable members (members of the property, never archived).
      const units = await this.d.parties.allUnits(tenantId, propertyId);
      const members = await this.d.parties.billableMembers(tenantId, propertyId);
      return { ok: true, flags, moveIns, today, ...(await this.withSubjects(tenantId, propertyId, units, members)) };
    }
    const unitIds = input.targets.filter((t) => t.kind === 'unit').map((t) => t.id);
    const memberIds = input.targets.filter((t) => t.kind === 'member').map((t) => t.id);
    const units = unitIds.length ? await this.d.parties.units(tenantId, propertyId, unitIds) : [];
    const members = memberIds.length ? await this.d.parties.members(tenantId, propertyId, memberIds) : [];
    const haveUnit = new Set(units.map((u) => u.id));
    const haveMember = new Set(members.filter((m) => m.status !== 'archived').map((m) => m.id));
    const lackUnit = unitIds.find((id) => !haveUnit.has(id));
    if (lackUnit !== undefined) return { ok: false, kind: 'unit', id: lackUnit };
    const lackMember = memberIds.find((id) => !haveMember.has(id));
    if (lackMember !== undefined) return { ok: false, kind: 'member', id: lackMember };
    return { ok: true, flags, moveIns, today, ...(await this.withSubjects(tenantId, propertyId, units, members)) };
  }

  /** BIL-14 / PRK-09: the two P1 flags of a run, read before any transaction opens (tenancy, platform default on). */
  private async runFlags(tenantId: string): Promise<RunFlags> {
    const flag = (name: BillingFlag) => this.d.flags.isEnabled(tenantId, name);
    return { proRata: await flag('bil.pro_rata'), parking: await flag('prk.billing') };
  }

  /**
   * A6 (CLAUDE.md section 5): the primary occupant of each unit and its allotted parking spaces, each read once for the whole
   * run (one batched read of each), before any transaction. The preview stores them; the post re-reads them (PREVIEW_STALE
   * on a change); the batch bills the occupant stored with the item, never a live read.
   */
  private async withSubjects(
    tenantId: string,
    propertyId: string,
    units: readonly UnitRef[],
    members: readonly MemberRef[],
  ): Promise<Omit<PlanFacts, 'flags' | 'moveIns' | 'today'>> {
    const occupantOf = new Map<string, string>();
    const allotmentsOf = new Map<string, string[]>();
    const spaceLabelOf = new Map<string, string>();
    const unitIds = units.map((u) => u.id);
    if (unitIds.length > 0) {
      const asOf = this.d.clock.now();
      for (const o of await this.d.parties.primaryOccupants(tenantId, propertyId, unitIds, asOf))
        occupantOf.set(o.unitId, o.memberId);
      // One batched read for the allotments and their space labels (R5).
      for (const a of await this.d.parties.parkingAllotments(tenantId, propertyId, unitIds, asOf)) {
        allotmentsOf.set(a.flatUnitId, [...(allotmentsOf.get(a.flatUnitId) ?? []), a.spaceUnitId]);
        spaceLabelOf.set(a.spaceUnitId, a.spaceCode);
      }
    }
    const labelOf = new Map(units.map((u) => [u.id, u.code] as const));
    return { units, members, occupantOf, allotmentsOf, labelOf, spaceLabelOf };
  }

  /** BIL-05 / BIL-08: a preview. Writes the run and its items only; no invoice, number, ledger row or account. */
  async preview(
    actor: Actor,
    propertyId: string,
    input: RunPreviewInput,
    idem: { readonly key: string; readonly requestHash: string },
    meta: RequestMeta,
  ): R<IdempotentResponse<InvoiceRunDto>> {
    return this.planRun(actor, propertyId, input, idem, meta, {});
  }

  /**
   * I4 slice 6 (BIL-06, m8): the planning of a run. The scheduler's wait-for-approval mode plans a recurring run awaiting
   * approval, with its event, through a subclass that is not exported from the package index (system-entry.ts); the option is
   * not on the public preview above.
   */
  protected async planRun(
    actor: Actor,
    propertyId: string,
    input: RunPreviewInput,
    idem: { readonly key: string; readonly requestHash: string },
    meta: RequestMeta,
    opts: { readonly awaitingApproval?: boolean },
  ): R<IdempotentResponse<InvoiceRunDto>> {
    const e = await enter(this.d, actor, propertyId, 'invoice:create', meta, { type: 'invoice_run' });
    if (!e.ok) return e;
    const checked = validatePreview(input);
    if (!checked.ok) return checked;
    const tenantId = e.value.tenantId;
    const stored = await this.d.uow.storedIdempotency({ tenantId, propertyId }, actor.userId, idem.key);
    if (stored && stored.statusCode !== null) {
      if (stored.requestHash !== idem.requestHash)
        return err(
          appError(
            AppErrorCodes.IDEMPOTENCY_KEY_REUSED,
            'This Idempotency-Key was already used for a different request',
          ),
        );
      return ok({ status: stored.statusCode, body: stored.response as InvoiceRunDto, replayed: true });
    }
    const day =
      input.kind === 'recurring' ? (input.period ?? localDateInZone(this.d.clock.now(), e.value.timezone)) : null;
    const today = localDateInZone(this.d.clock.now(), e.value.timezone);
    const facts = await this.factsOf(tenantId, propertyId, input, day, today);
    if (!facts.ok)
      return notFoundLogged(
        this.d.denials,
        actor,
        'invoice:create',
        { tenantId, propertyId, entityType: facts.kind, entityId: facts.id },
        meta,
      );
    const plan = await this.planned(tenantId, propertyId, input, day, facts);
    // BR-MNY-01 (C4): a run whose total would pass 2^53-1 paise is refused before anything is stored.
    const previewTotal = plan.items.reduce((sum, i) => sum + (i.state === 'ready' ? i.totalMinor : zero), zero);
    if (previewTotal > MAX_MONEY_PAISE)
      return err(
        domainError(
          ReceivablesErrorCodes.AMOUNT_OUT_OF_RANGE,
          'The run total would pass 2^53-1 paise; nothing is stored (BR-MNY-01)',
        ),
      );
    const scope = { tenantId, propertyId, userId: actor.userId };
    return abortable(() =>
      this.d.uow.run(scope, async (tx) => {
        const written = await idempotentWrite(
          tx.idempotency,
          { key: idem.key, tenantId, actorId: actor.userId, requestHash: idem.requestHash, now: this.d.clock.now() },
          async () => {
            if (plan.period !== null && (await tx.runs.liveRecurringFor(plan.period.start)) !== null)
              abort(
                domainError(
                  ReceivablesErrorCodes.RUN_EXISTS,
                  'A recurring run of this period is already live (BR-BIL-01)',
                ),
              );
            const now = this.d.clock.now();
            const id = this.d.ids.next();
            const counts = {
              ready: plan.items.filter((i) => i.state === 'ready').length,
              skipped: plan.items.filter((i) => i.state === 'skipped').length,
              exception: plan.items.filter((i) => i.state === 'exception').length,
            };
            const run: InvoiceRunRow = {
              id,
              tenantId,
              propertyId,
              kind: input.kind,
              state: opts.awaitingApproval === true ? 'awaiting_approval' : 'previewed',
              periodStart: plan.period?.start ?? null,
              periodEnd: plan.period?.end ?? null,
              cycle: input.kind === 'recurring' ? plan.settings.cycle : null,
              issueDate: null,
              dueDate: null,
              batchSize: plan.settings.batchSize,
              snapshotHash: plan.hash,
              itemCount: plan.items.length,
              readyCount: counts.ready,
              postedCount: 0,
              skippedCount: counts.skipped,
              exceptionCount: counts.exception,
              totalMinor: plan.items.reduce((sum, i) => sum + (i.state === 'ready' ? i.totalMinor : zero), zero),
              postedTotalMinor: zero,
              failureCode: null,
              adHocLines: input.kind === 'ad_hoc' ? adHocLinesOf(input.lines) : [],
              createdAt: now,
              updatedAt: now,
              createdBy: actor.userId,
              version: 1,
            };
            const items: InvoiceRunItemRow[] = plan.items.map((p, i) => ({
              id: this.d.ids.next(),
              tenantId,
              propertyId,
              runId: id,
              position: i + 1,
              subjectKind: p.subjectKind,
              subjectId: p.subjectId,
              accountId: null,
              state: p.state,
              code: p.code,
              warnings: [...p.warnings],
              feePlanId: p.feePlanId,
              feePlanVersion: p.feePlanVersion,
              snapshot: p.payload,
              itemHash: itemHashOf(p, this.d.digest),
              totalMinor: p.totalMinor,
              invoiceId: null,
              version: 1,
            }));
            await tx.runs.insert(run, items);
            if (run.state === 'awaiting_approval')
              await tx.outbox.append({
                type: INVOICE_RUN_AWAITING_APPROVAL,
                tenantId,
                propertyId,
                aggregateId: id,
                payload: { runId: id, kind: run.kind, periodStart: run.periodStart, periodEnd: run.periodEnd },
              });
            await tx.audit.record({
              action: 'receivables.invoice-run.previewed',
              entityType: 'invoice_run',
              entityId: id,
              tenantId,
              propertyId,
              ...auditBy(actor, meta),
              after: {
                kind: run.kind,
                itemCount: run.itemCount,
                readyCount: run.readyCount,
                exceptionCount: run.exceptionCount,
              },
            });
            return {
              status: 201,
              body: runView(run, plan.dangling.length ? plan.dangling.map(danglingView) : undefined),
            };
          },
        );
        return ok({ status: written.status, body: written.body as InvoiceRunDto, replayed: written.replayed });
      }),
    );
  }

  /** BR-ACC-01 / API-08: one run of the property; `include=items` embeds its first page of items. */
  async get(
    actor: Actor,
    propertyId: string,
    runId: string,
    includeItems: boolean,
    meta: RequestMeta,
  ): R<InvoiceRunDto> {
    const e = await enter(this.d, actor, propertyId, 'invoice:read', meta, { type: 'invoice_run', id: runId });
    if (!e.ok) return e;
    return auditDenialAfter(this.d, actor, 'invoice:read', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.snapshot({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const run = await tx.runs.get(runId);
          if (!run) return deny({ type: 'invoice_run', id: runId });
          const items = includeItems ? await tx.runItems.firstOf(runId, 100) : null;
          const view = runView(run);
          return ok(items ? { ...view, items: items.map(runItemView) } : view);
        }),
      ),
    );
  }

  /** API-08: a keyset page of the property's runs, filtered by state and kind. */
  async list(
    actor: Actor,
    propertyId: string,
    request: PageRequest,
    filter: InvoiceRunFilter,
    meta: RequestMeta,
  ): R<Page<InvoiceRunDto>> {
    const e = await enter(this.d, actor, propertyId, 'invoice:read', meta, { type: 'invoice_run' });
    if (!e.ok) return e;
    return abortable(async () =>
      ok(
        await this.d.uow.snapshot({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const page = await tx.runs.page(request, filter);
          return { items: page.items.map((r) => runView(r)), nextCursor: page.nextCursor };
        }),
      ),
    );
  }

  /** API-08: a keyset page of one run's items, filtered by state and exception code. */
  async items(
    actor: Actor,
    propertyId: string,
    runId: string,
    request: PageRequest,
    filter: { readonly state?: RunItemStateName; readonly code?: string },
    meta: RequestMeta,
  ): R<Page<InvoiceRunItemDto>> {
    const e = await enter(this.d, actor, propertyId, 'invoice:read', meta, { type: 'invoice_run', id: runId });
    if (!e.ok) return e;
    return auditDenialAfter(this.d, actor, 'invoice:read', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.snapshot({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          if (!(await tx.runs.get(runId))) return deny({ type: 'invoice_run', id: runId });
          const page = await tx.runItems.page(request, runId, filter);
          return ok({ items: page.items.map(runItemView), nextCursor: page.nextCursor });
        }),
      ),
    );
  }

  /** BIL-05: the post. A changed planning content since the preview is PREVIEW_STALE; the run stays previewed. */
  async post(
    actor: Actor,
    propertyId: string,
    runId: string,
    version: number,
    idem: IdemKey,
    meta: RequestMeta,
  ): R<IdempotentResponse<InvoiceRunDto>> {
    return this.startPosting(actor, propertyId, runId, version, idem, meta, 'post');
  }

  /** BIL-05: a failed run posts again from its unposted items, with the stored issue date and snapshot (no re-read). */
  async resume(
    actor: Actor,
    propertyId: string,
    runId: string,
    version: number,
    idem: IdemKey,
    meta: RequestMeta,
  ): R<IdempotentResponse<InvoiceRunDto>> {
    return this.startPosting(actor, propertyId, runId, version, idem, meta, 'resume');
  }

  private async startPosting(
    actor: Actor,
    propertyId: string,
    runId: string,
    version: number,
    idem: IdemKey,
    meta: RequestMeta,
    mode: 'post' | 'resume',
  ): R<IdempotentResponse<InvoiceRunDto>> {
    const e = await enter(this.d, actor, propertyId, 'invoice:create', meta, { type: 'invoice_run', id: runId });
    if (!e.ok) return e;
    const tenantId = e.value.tenantId;
    const stored = await this.d.uow.storedIdempotency({ tenantId, propertyId }, actor.userId, idem.key);
    if (stored && stored.statusCode !== null) {
      if (stored.requestHash !== idem.requestHash)
        return err(
          appError(
            AppErrorCodes.IDEMPOTENCY_KEY_REUSED,
            'This Idempotency-Key was already used for a different request',
          ),
        );
      return ok({ status: stored.statusCode, body: stored.response as InvoiceRunDto, replayed: true });
    }
    const current = await this.d.uow.snapshot({ tenantId, propertyId, userId: actor.userId }, (tx) =>
      tx.runs.get(runId),
    );
    if (!current)
      return notFoundLogged(
        this.d.denials,
        actor,
        'invoice:create',
        { tenantId, propertyId, entityType: 'invoice_run', entityId: runId },
        meta,
      );
    // m2: only a previewed run posts; a failed run posts again through resume only (BIL-05). A3: resume also accepts a run
    // that is posting, and re-emits its post request (a duplicate job is harmless).
    if (mode === 'post' && current.state !== 'previewed' && current.state !== 'awaiting_approval')
      return err(invalidRunState(current.state));
    if (mode === 'resume' && current.state !== 'failed' && current.state !== 'posting')
      return err(invalidRunState(current.state));
    if (mode === 'post') {
      // OQ-66: the re-read on the posting day. A change of any planning input since the preview is PREVIEW_STALE.
      const input = await this.inputOf(current);
      const today = localDateInZone(this.d.clock.now(), e.value.timezone);
      const facts = await this.factsOf(tenantId, propertyId, input, current.periodStart, today);
      if (!facts.ok)
        return notFoundLogged(
          this.d.denials,
          actor,
          'invoice:create',
          { tenantId, propertyId, entityType: facts.kind, entityId: facts.id },
          meta,
        );
      const again = await this.planned(tenantId, propertyId, input, current.periodStart, facts);
      if (again.hash !== current.snapshotHash)
        return err(
          appError(AppErrorCodes.PREVIEW_STALE, 'The run was previewed on other inputs; preview it again (OQ-66)'),
        );
    }
    return abortable(() =>
      this.d.uow.run({ tenantId, propertyId, userId: actor.userId }, async (tx) => {
        const written = await idempotentWrite(
          tx.idempotency,
          { key: idem.key, tenantId, actorId: actor.userId, requestHash: idem.requestHash, now: this.d.clock.now() },
          async () => {
            const gate = await enterPostingGate(tx, { timezone: e.value.timezone, clock: this.d.clock });
            const run = await tx.runs.get(runId, { forUpdate: true });
            if (!run) abort(domainError('NOT_FOUND', 'Not found'));
            if (mode === 'resume' && run.state === 'posting') {
              // A3: a re-emission of the post request for a run already posting: the state stays posting, the batches
              // stay where they are, and a duplicate job posts nothing twice (the items are decided once).
              if (run.version !== version) abort(versionConflict());
              await tx.outbox.append({
                type: INVOICE_RUN_POST_REQUESTED,
                tenantId,
                propertyId,
                aggregateId: run.id,
                payload: { runId: run.id, requestedBy: actor.userId, issueDate: run.issueDate, dueDate: run.dueDate },
              });
              await tx.audit.record({
                action: 'receivables.invoice-run.resume-requested',
                entityType: 'invoice_run',
                entityId: run.id,
                tenantId,
                propertyId,
                ...auditBy(actor, meta),
                before: { state: 'posting' },
                after: { state: 'posting' },
              });
              return { status: 202, body: runView(run) };
            }
            if (!invoiceRunMachine.canTransition(run.state, 'posting')) abort(invalidRunState(run.state));
            if (mode === 'resume' && run.state !== 'failed') abort(invalidRunState(run.state));
            if (run.version !== version) abort(versionConflict());
            // A5 (M7, OQ-66): a recurring run posts on or after its period's invoice date, on the property's local day.
            if (mode === 'post' && run.kind === 'recurring' && run.periodStart !== null) {
              const invoiceDate = billingPeriodContaining(run.periodStart, gate.settings).issueDate;
              if (gate.today < invoiceDate)
                abort(
                  domainError(
                    ReceivablesErrorCodes.RUN_NOT_DUE,
                    'The period is not yet due: a recurring run posts on or after its invoice date (OQ-66)',
                  ),
                );
            }
            // OQ-66: the issue date is the posting day and never changes after the first post; the due date follows it.
            const issueDate = run.issueDate ?? gate.today;
            const dueDate = run.dueDate ?? dueDateFor(issueDate, gate.settings.dueOffsetDays);
            const next: InvoiceRunRow = {
              ...run,
              state: 'posting',
              issueDate,
              dueDate,
              failureCode: null,
              version: run.version + 1,
              updatedAt: this.d.clock.now(),
            };
            if (!(await tx.runs.update(next, run.version))) abort(versionConflict());
            await tx.outbox.append({
              type: INVOICE_RUN_POST_REQUESTED,
              tenantId,
              propertyId,
              aggregateId: run.id,
              payload: { runId: run.id, requestedBy: actor.userId, issueDate, dueDate },
            });
            await tx.audit.record({
              action:
                mode === 'post' ? 'receivables.invoice-run.post-requested' : 'receivables.invoice-run.resume-requested',
              entityType: 'invoice_run',
              entityId: run.id,
              tenantId,
              propertyId,
              ...auditBy(actor, meta),
              before: { state: run.state },
              after: { state: 'posting', issueDate, dueDate },
            });
            return { status: 202, body: runView(next) };
          },
        );
        return ok({ status: written.status, body: written.body as InvoiceRunDto, replayed: written.replayed });
      }),
    );
  }

  /** The input a stored run is planned from again: its kind, its period and, for a bulk run, its targets and lines. */
  private async inputOf(run: InvoiceRunRow): Promise<RunPreviewInput> {
    if (run.kind === 'recurring') return { kind: 'recurring', period: run.periodStart };
    const items = await this.d.uow.snapshot({ tenantId: run.tenantId, propertyId: run.propertyId }, (tx) =>
      tx.runItems.firstOf(run.id, MAX_TARGETS),
    );
    return {
      kind: 'ad_hoc',
      targets: items.map((i) => ({ kind: i.subjectKind, id: i.subjectId })),
      lines: run.adHocLines.map((l) => ({
        chargeHeadId: l.chargeHeadId,
        amountMinor: BigInt(l.amountMinor),
        description: l.description,
      })),
    };
  }

  /** BIL-05: a discard of a run that is not posting; version-checked. */
  async discard(actor: Actor, propertyId: string, runId: string, version: number, meta: RequestMeta): R<InvoiceRunDto> {
    const e = await enter(this.d, actor, propertyId, 'invoice:delete', meta, { type: 'invoice_run', id: runId });
    if (!e.ok) return e;
    const tenantId = e.value.tenantId;
    // m12: a run the property does not hold is a 404 whose denial row is written after the transaction (auditDenialAfter).
    return auditDenialAfter(this.d, actor, 'invoice:delete', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run({ tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const run = await tx.runs.get(runId, { forUpdate: true });
          if (!run) return deny({ type: 'invoice_run', id: runId });
          if (!invoiceRunMachine.canTransition(run.state, 'discarded')) return err(invalidRunState(run.state));
          if (run.version !== version) return err(versionConflict());
          const next: InvoiceRunRow = {
            ...run,
            state: 'discarded',
            version: run.version + 1,
            updatedAt: this.d.clock.now(),
          };
          if (!(await tx.runs.update(next, run.version))) return err(versionConflict());
          await tx.audit.record({
            action: 'receivables.invoice-run.discarded',
            entityType: 'invoice_run',
            entityId: run.id,
            tenantId,
            propertyId,
            ...auditBy(actor, meta),
            before: { state: run.state },
            after: { state: 'discarded' },
          });
          return ok(runView(next));
        }),
      ),
    );
  }
}

/** The idempotency key of a run write, with its request hash (ADR-0007). */
export interface IdemKey {
  readonly key: string;
  readonly requestHash: string;
}

/** The outcome of one poster invocation (for the worker and the tests). */
export interface PostOutcome {
  readonly status: 'completed' | 'in_progress' | 'failed' | 'duplicate' | 'not_posting' | 'not_found';
  readonly invoices: number;
  readonly skipped: number;
  readonly code?: string;
}

/**
 * What the poster needs: the unit of work, the clock and ids, the property's timezone and the bill-to reads. The poster
 * never reads a unit or a plan through the parties; it posts the stored content.
 */
export type RunPosterDeps = Pick<ReceivablesDeps, 'uow' | 'ids' | 'clock' | 'properties'> & {
  readonly parties: Pick<BillingParties, 'members'>;
};

/** The worker's processor: posts the ready items of a run in batches of its stored size, one transaction each. */
export class InvoiceRunPoster {
  constructor(private readonly d: RunPosterDeps) {}

  async postRequested(job: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly runId: string;
    readonly eventId: string;
    readonly requestedBy: string;
    readonly requestId: string;
  }): Promise<PostOutcome> {
    const scope = { tenantId: job.tenantId, propertyId: job.propertyId };
    const meta: RequestMeta = { requestId: job.requestId, ip: null, userAgent: null };
    const actor: Actor = {
      userId: job.requestedBy,
      sessionId: job.requestId,
      isPlatformAdmin: false,
      activeTenantId: job.tenantId,
      activePropertyId: job.propertyId,
      grants: [],
    };
    let invoices = 0;
    let skipped = 0;
    for (;;) {
      // A7 (M10, ORG-07): the property is read on every batch. An archived property stops its run: the run fails with a
      // stable reason and no further invoice is posted; the posted ones stay posted.
      const property = await this.d.properties.find(job.tenantId, job.propertyId);
      if (!property) return { status: 'not_found', invoices, skipped };
      if (property.archived) {
        await this.fail(scope, job.runId, PROPERTY_ARCHIVED_CODE);
        return { status: 'failed', invoices, skipped, code: PROPERTY_ARCHIVED_CODE };
      }
      const prefetch = await this.d.uow.snapshot(scope, async (tx) => {
        const run = await tx.runs.get(job.runId);
        if (!run) return null;
        // m8: whether an earlier delivery of this event already consumed it (its batches are recorded in the inbox).
        const seen = await tx.inbox.seen(RUN_POSTER_CONSUMER, job.eventId);
        return { run, seen, batch: await tx.runItems.readyAfter(job.runId, 0, run.batchSize) };
      });
      if (!prefetch || prefetch.run.propertyId !== job.propertyId) return { status: 'not_found', invoices, skipped };
      const { run, batch, seen } = prefetch;
      if (run.state === 'failed') return { status: 'failed', invoices, skipped, code: run.failureCode ?? undefined };
      if (run.state === 'posted' || run.state === 'discarded')
        return { status: seen ? 'duplicate' : 'completed', invoices, skipped };
      if (run.state !== 'posting') return { status: 'not_posting', invoices, skipped };
      if (batch.length === 0) {
        await this.finish(scope, job, actor);
        return { status: 'completed', invoices, skipped };
      }
      const names = await this.namesOf(job.tenantId, job.propertyId, batch);
      try {
        const outcome = await this.d.uow.run(scope, (tx) =>
          this.postBatch(tx, {
            candidate: batch,
            names,
            timezone: property.timezone,
            actor,
            meta,
            job: { ...job },
          }),
        );
        if (outcome === 'retry') continue;
        invoices += outcome.invoices;
        skipped += outcome.skipped;
      } catch (e) {
        if (!(e instanceof UseCaseAbort)) throw e;
        // A2 (M2): contention is transient. The batch rolled back, nothing is decided, and the job is rethrown so the queue
        // redelivers it (CLAUDE.md section 9). Only a deterministic refusal fails the run. R4: a collecting entity change
        // that takes effect after today is pending until its date (OQ-67), so the batch waits for it the same way.
        if (isContention(e.error) || e.error.code === ReceivablesErrorCodes.ENTITY_CHANGE_PENDING) throw e;
        await this.fail(scope, job.runId, e.error.code);
        return { status: 'failed', invoices, skipped, code: e.error.code };
      }
    }
  }

  /**
   * The bill-to names of a batch, read before its transaction (OQ-64, OQ-78); archived members are never billed. A6: the
   * occupant of a unit is the one stored with its item at the preview (no live occupant read); only names are read here.
   */
  private async namesOf(
    tenantId: string,
    propertyId: string,
    batch: readonly InvoiceRunItemRow[],
  ): Promise<{ readonly occupantOf: ReadonlyMap<string, string | null>; readonly names: ReadonlyMap<string, string> }> {
    const occupantOf = new Map<string, string | null>(
      batch.flatMap((i) =>
        i.subjectKind === 'unit' ? [[i.subjectId, i.snapshot?.occupantMemberId ?? null] as const] : [],
      ),
    );
    const memberIds = [
      ...new Set([
        ...batch.filter((i) => i.subjectKind === 'member').map((i) => i.subjectId),
        ...[...occupantOf.values()].filter((m): m is string => m !== null),
      ]),
    ];
    const members = memberIds.length > 0 ? await this.d.parties.members(tenantId, propertyId, memberIds) : [];
    return {
      occupantOf,
      names: new Map(members.filter((m) => m.status !== 'archived').map((m) => [m.id, m.name] as const)),
    };
  }

  /**
   * One batch in one transaction, in the ADR-0015 order: the gate (FOR SHARE), the run row (FOR UPDATE: the run-level
   * serialisation of two replicas), the batch selected again under that lock, the accounts ascending, the recurring skip
   * under the account lock, the posting engine (invoices, then the series last), the item decisions and the counters. A
   * batch that differs from the prefetched one is a retry, never a wrong posting.
   */
  private async postBatch(
    tx: ReceivablesTx,
    c: {
      readonly candidate: readonly InvoiceRunItemRow[];
      readonly names: {
        readonly occupantOf: ReadonlyMap<string, string | null>;
        readonly names: ReadonlyMap<string, string>;
      };
      readonly timezone: string;
      readonly actor: Actor;
      readonly meta: RequestMeta;
      readonly job: {
        readonly runId: string;
        readonly tenantId: string;
        readonly propertyId: string;
        readonly eventId: string;
      };
    },
  ): Promise<'retry' | { readonly invoices: number; readonly skipped: number }> {
    const gate = await enterPostingGate(tx, { timezone: c.timezone, clock: this.d.clock });
    const run = await tx.runs.get(c.job.runId, { forUpdate: true });
    if (!run || run.state !== 'posting') return { invoices: 0, skipped: 0 };
    // m8: the event is recorded in the inbox by the batch that consumes it, in the same transaction as the batch's effect.
    await tx.inbox.record(RUN_POSTER_CONSUMER, c.job.eventId, c.job.tenantId);
    const batch = await tx.runItems.readyAfter(c.job.runId, 0, run.batchSize);
    if (batch.length !== c.candidate.length || batch.some((b, i) => b.id !== c.candidate[i]?.id)) return 'retry';
    const locked = await tx.accounts.lockParties(batch.map((i) => ({ kind: i.subjectKind, id: i.subjectId })));
    const accountOf = new Map<string, string>();
    for (const a of locked)
      accountOf.set(a.unitId ? subjectKeyOf('unit', a.unitId) : subjectKeyOf('member', a.memberId ?? ''), a.id);
    const invoiced = new Set<string>();
    if (run.kind === 'recurring' && run.periodStart !== null && run.periodEnd !== null)
      for (const row of await tx.invoices.recurringPeriodsOf([...accountOf.values()], run.periodStart, run.periodEnd))
        invoiced.add(row.accountId);
    const decisions: Decision[] = [];
    const drafts: { readonly item: InvoiceRunItemRow; readonly draft: PostingDraft; readonly accountId: string }[] = [];
    for (const item of batch) {
      const accountId = accountOf.get(subjectKeyOf(item.subjectKind, item.subjectId));
      if (!accountId) return 'retry';
      if (run.kind === 'recurring' && invoiced.has(accountId)) {
        decisions.push({
          id: item.id,
          state: 'skipped',
          accountId,
          invoiceId: null,
          code: 'ALREADY_INVOICED',
          total: zero,
        });
        continue;
      }
      drafts.push({ item, draft: draftOf(item, run, c.names), accountId });
    }
    const ctx: PostingContext = {
      tenantId: c.job.tenantId,
      propertyId: c.job.propertyId,
      timezone: c.timezone,
      actor: c.actor,
      meta: c.meta,
      ids: this.d.ids,
      clock: this.d.clock,
      issueOn: run.issueDate ?? gate.today,
    };
    const results = await postDrafts(tx, ctx, drafts);
    for (const r of results)
      decisions.push(
        r.invoiceId
          ? {
              id: r.item.id,
              state: 'posted',
              accountId: r.accountId,
              invoiceId: r.invoiceId,
              code: null,
              total: r.total,
            }
          : r.exceptionCode
            ? {
                id: r.item.id,
                state: 'exception',
                accountId: r.accountId,
                invoiceId: null,
                code: r.exceptionCode,
                total: zero,
              }
            : {
                id: r.item.id,
                state: 'skipped',
                accountId: r.accountId,
                invoiceId: null,
                code: r.skipCode ?? 'ALREADY_INVOICED',
                total: zero,
              },
      );
    // m7: every decision is a move of the item machine from ready (the database fixes it as well, 0034).
    for (const d of decisions)
      if (!runItemMachine.canTransition('ready', d.state))
        abort(domainError('INVALID_STATE', 'An item cannot move so'));
    await tx.runItems.decide(
      decisions.map((d) => ({
        id: d.id,
        state: d.state,
        accountId: d.accountId,
        invoiceId: d.invoiceId,
        code: d.code,
      })),
    );
    const counts = await tx.runItems.countsOf(c.job.runId);
    const next: InvoiceRunRow = {
      ...run,
      readyCount: counts.ready,
      postedCount: counts.posted,
      skippedCount: counts.skipped,
      exceptionCount: counts.exception,
      // A1 (M1): the previewed total stays; the posted total is recomputed from the invoices of the run.
      postedTotalMinor: await tx.runItems.postedTotalOf(c.job.runId),
      version: run.version + 1,
      updatedAt: this.d.clock.now(),
    };
    if (!(await tx.runs.update(next, run.version))) throw new UseCaseAbort(versionConflict());
    return {
      invoices: decisions.filter((d) => d.state === 'posted').length,
      skipped: decisions.filter((d) => d.state === 'skipped').length,
    };
  }

  /**
   * The last batch is posted: the run is posted, the inbox records the event in the same transaction, and the completion
   * event is written (ADR-0006). Idempotent: a run that is no longer posting is left as it is.
   */
  private async finish(
    scope: { readonly tenantId: string; readonly propertyId: string },
    job: { readonly runId: string; readonly eventId: string; readonly requestId: string },
    actor: Actor,
  ): Promise<void> {
    await this.d.uow.run(scope, async (tx) => {
      const run = await tx.runs.get(job.runId, { forUpdate: true });
      if (!run || run.state !== 'posting') return;
      // m7: the finish is a move of the run machine (posting to posted).
      if (!invoiceRunMachine.canTransition(run.state, 'posted')) abort(invalidRunState(run.state));
      // The dates are fixed when the post starts (OQ-66); a posting run always has them.
      if (run.issueDate === null || run.dueDate === null) throw new Error('a posting run has its issue and due dates');
      const counts = await tx.runItems.countsOf(job.runId);
      const next: InvoiceRunRow = {
        ...run,
        state: 'posted',
        readyCount: counts.ready,
        postedCount: counts.posted,
        skippedCount: counts.skipped,
        exceptionCount: counts.exception,
        postedTotalMinor: await tx.runItems.postedTotalOf(job.runId),
        version: run.version + 1,
        updatedAt: this.d.clock.now(),
      };
      if (!(await tx.runs.update(next, run.version))) throw new UseCaseAbort(versionConflict());
      await tx.inbox.record(RUN_POSTER_CONSUMER, job.eventId, scope.tenantId);
      // D3 / m14: the posted event names the run's kind, period, issue and due dates, counts and total (ids and paise only).
      await tx.outbox.append({
        type: INVOICE_RUN_POSTED,
        tenantId: scope.tenantId,
        propertyId: scope.propertyId,
        aggregateId: run.id,
        payload: {
          runId: run.id,
          kind: run.kind,
          periodStart: run.periodStart,
          periodEnd: run.periodEnd,
          issueDate: run.issueDate,
          dueDate: run.dueDate,
          postedCount: String(counts.posted),
          skippedCount: String(counts.skipped),
          exceptionCount: String(counts.exception),
          totalMinor: next.postedTotalMinor.toString(),
        },
      });
      await tx.audit.record({
        action: 'receivables.invoice-run.posted',
        entityType: 'invoice_run',
        entityId: run.id,
        tenantId: scope.tenantId,
        propertyId: scope.propertyId,
        ...auditBy(actor, { requestId: job.requestId, ip: null, userAgent: null }),
        before: { state: 'posting' },
        after: {
          state: 'posted',
          postedCount: counts.posted,
          skippedCount: counts.skipped,
          totalMinor: next.postedTotalMinor.toString(),
        },
      });
    });
  }

  /** A run that cannot post is failed with its code; its unposted items stay ready for a resume (BIL-05, D3). */
  private async fail(
    scope: { readonly tenantId: string; readonly propertyId: string },
    runId: string,
    code: string,
  ): Promise<void> {
    await this.d.uow.run(scope, async (tx) => {
      const run = await tx.runs.get(runId, { forUpdate: true });
      if (!run || run.state !== 'posting') return;
      // m7: the failure is a move of the run machine (posting to failed).
      if (!invoiceRunMachine.canTransition(run.state, 'failed')) abort(invalidRunState(run.state));
      const next: InvoiceRunRow = {
        ...run,
        state: 'failed',
        failureCode: code,
        version: run.version + 1,
        updatedAt: this.d.clock.now(),
      };
      // A version that moved means another writer decided the run: the failure is not recorded twice.
      if (!(await tx.runs.update(next, run.version))) return;
      await tx.outbox.append({
        type: INVOICE_RUN_FAILED,
        tenantId: scope.tenantId,
        propertyId: scope.propertyId,
        aggregateId: run.id,
        payload: { runId: run.id, kind: run.kind, failureCode: code },
      });
    });
  }
}

// ---------- helpers ----------

interface Decision {
  readonly id: string;
  readonly state: 'posted' | 'skipped' | 'exception';
  readonly accountId: string | null;
  readonly invoiceId: string | null;
  readonly code: string | null;
  readonly total: bigint;
}

/** The posting draft of one ready item: its lines from the stored content, its bill-to, its source and its period. */
function draftOf(
  item: InvoiceRunItemRow,
  run: InvoiceRunRow,
  names: { readonly occupantOf: ReadonlyMap<string, string | null>; readonly names: ReadonlyMap<string, string> },
): PostingDraft {
  const payload: RunItemPayload = item.snapshot ?? {
    occupantMemberId: null,
    parkingSpaceIds: [],
    lines: [],
    headValues: [],
    roundOffMinor: '0',
    subtotalMinor: '0',
    taxMinor: '0',
    totalMinor: '0',
  };
  const heads = new Map(payload.headValues.map((h) => [h.chargeHeadId, h] as const));
  const lines: ValidInvoiceLine[] = payload.lines.map((l) => {
    const head = heads.get(l.chargeHeadId);
    return {
      description: l.description,
      hsnSac: l.hsnSac,
      taxRateBp: BigInt(l.taxRateBp),
      amountMinor: BigInt(l.amountMinor),
      chargeHeadId: l.chargeHeadId,
      allocationPriority: head?.allocationPriority ?? null,
      ledgerCode: head?.ledgerCode ?? null,
    };
  });
  const memberId = item.subjectKind === 'unit' ? (names.occupantOf.get(item.subjectId) ?? null) : item.subjectId;
  const name = memberId !== null ? names.names.get(memberId) : undefined;
  const billTarget: BillTarget =
    item.subjectKind === 'unit'
      ? { kind: 'unit', occupantMemberId: memberId }
      : { kind: 'member', memberId: item.subjectId };
  const billTo = memberId !== null && name !== undefined ? billToOf(billTarget, new Map([[memberId, name]])) : null;
  const recurring =
    run.kind === 'recurring' && item.feePlanId && run.periodStart && run.periodEnd
      ? { feePlanId: item.feePlanId, periodStart: run.periodStart, periodEnd: run.periodEnd }
      : undefined;
  return {
    party: { kind: item.subjectKind, id: item.subjectId },
    lines,
    billTo,
    unitLabel: item.subjectKind === 'unit' ? (payload.unitLabel ?? null) : null,
    source: run.kind === 'recurring' ? 'recurring' : 'ad_hoc',
    dueDate: run.dueDate ?? undefined,
    ...(recurring ? { recurring } : {}),
    runId: run.id,
  };
}

/**
 * A3: the refusals of the posting engine that belong to one item (its data, its account or its unit), not to the run. Such a
 * refusal marks the item an exception with its code and the run goes on; any other refusal fails the run (BIL-05).
 */
const ITEM_REFUSAL_CODES: ReadonlySet<string> = new Set<string>([
  ReceivablesErrorCodes.AMOUNT_OUT_OF_RANGE,
  ReceivablesErrorCodes.TAX_REGISTRATION_REQUIRED,
  ReceivablesErrorCodes.UNIT_BLOCKED,
  ReceivablesErrorCodes.UNIT_NOT_BILLABLE,
  'LEDGER_CODE_MISSING',
  'CHARGE_HEAD_MISSING',
  'UNIT_NOT_FOUND',
]);
const isItemRefusal = (e: unknown): e is UseCaseAbort =>
  e instanceof UseCaseAbort && ITEM_REFUSAL_CODES.has(e.error.code);

interface PostedDraft {
  readonly item: InvoiceRunItemRow;
  readonly accountId: string;
  readonly invoiceId: string | null;
  readonly total: bigint;
  /** ALREADY_INVOICED: the item is skipped (BR-BIL-01). */
  readonly skipCode?: string;
  /** A3: the item's own refusal, recorded as its exception code. */
  readonly exceptionCode?: string;
}

/**
 * The batch through the posting engine (BR-BIL-01, A3). The batch posts as one call inside a savepoint. When the batch is
 * refused for one item (a recurring duplicate, A3's item refusals), it is posted item by item: a duplicate is skipped, an
 * item refusal is that item's exception, and the other items post. Any other refusal (contention included) fails the batch.
 */
async function postDrafts(
  tx: ReceivablesTx,
  ctx: PostingContext,
  drafts: readonly { readonly item: InvoiceRunItemRow; readonly draft: PostingDraft; readonly accountId: string }[],
): Promise<PostedDraft[]> {
  if (drafts.length === 0) return [];
  try {
    const posted = await tx.savepoint(() =>
      postInvoices(
        tx,
        ctx,
        drafts.map((d) => d.draft),
      ),
    );
    return drafts.map((d, i) => ({
      item: d.item,
      accountId: d.accountId,
      invoiceId: posted[i]?.invoice.id ?? null,
      total: posted[i]?.invoice.totalMinor ?? zero,
    }));
  } catch (e) {
    if (!isAlreadyInvoiced(e) && !isItemRefusal(e)) throw e;
  }
  const out: PostedDraft[] = [];
  for (const d of drafts) {
    try {
      const [one] = await tx.savepoint(() => postInvoices(tx, ctx, [d.draft]));
      out.push({
        item: d.item,
        accountId: d.accountId,
        invoiceId: one?.invoice.id ?? null,
        total: one?.invoice.totalMinor ?? zero,
      });
    } catch (e) {
      if (isAlreadyInvoiced(e)) {
        out.push({ item: d.item, accountId: d.accountId, invoiceId: null, total: zero, skipCode: 'ALREADY_INVOICED' });
      } else if (isItemRefusal(e)) {
        out.push({
          item: d.item,
          accountId: d.accountId,
          invoiceId: null,
          total: zero,
          exceptionCode: e.error.code,
        });
      } else {
        throw e;
      }
    }
  }
  return out;
}

const isAlreadyInvoiced = (e: unknown): boolean =>
  e instanceof UseCaseAbort && e.error.code === ReceivablesErrorCodes.ALREADY_INVOICED;

const invalidRunState = (state: InvoiceRunStateName): DomainError =>
  domainError(AppErrorCodes.INVALID_STATE, `The run is ${state}; this change is not allowed from that state (BIL-05)`);

const versionConflict = (): DomainError =>
  domainError(AppErrorCodes.VERSION_CONFLICT, 'The record was changed by someone else; reload and retry');

const danglingView = (d: {
  readonly assignmentId: string;
  readonly targetType: string;
  readonly targetId: string;
}) => ({
  assignmentId: d.assignmentId,
  targetType: d.targetType,
  targetId: d.targetId,
});

const adHocLinesOf = (lines: readonly RunLineInput[]): RunAdHocLine[] =>
  lines.map((l) => ({
    chargeHeadId: l.chargeHeadId,
    amountMinor: l.amountMinor.toString(),
    description: l.description,
  }));

/** A preview's input is checked before any read: kinds, bounds, unique heads and targets, positive amounts (BIL-08, NFR-02). */
function validatePreview(input: RunPreviewInput): Result<true, DomainError> {
  const invalid = (field: string, message: string) =>
    err(domainError('VALIDATION_FAILED', 'Validation failed', [{ field, message }]));
  if (input.kind === 'recurring') return ok(true);
  if (input.targets.length === 0 || input.targets.length > MAX_TARGETS)
    return invalid('targets', `name 1 to ${MAX_TARGETS} targets`);
  if (input.lines.length === 0 || input.lines.length > MAX_LINES)
    return invalid('lines', `name 1 to ${MAX_LINES} lines`);
  if (new Set(input.lines.map((l) => l.chargeHeadId)).size !== input.lines.length)
    return invalid('lines', 'a charge head appears once');
  if (new Set(input.targets.map((t) => `${t.kind}:${t.id}`)).size !== input.targets.length)
    return invalid('targets', 'a target appears once');
  if (input.lines.some((l) => l.amountMinor <= zero)) return invalid('lines.amountMinor', 'must be greater than zero');
  return ok(true);
}
