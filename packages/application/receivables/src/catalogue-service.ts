import { abort, abortable, auditBy, must, type Page, type RequestMeta } from '@propsquare/application-kernel';
import {
  assignmentValues,
  chargeHeadValues,
  cycleMatchesProperty,
  DEFAULT_BILLING_SETTINGS,
  feePlanValues,
  resolvePlans,
  type AssignmentRecord,
  type AssignmentTarget,
  type ChargeHeadValues,
  type Cycle,
  type FeePlanValues,
  type PlanLineInput,
  type Resolution,
  type ResolutionSubject,
} from '@propsquare/domain-receivables';
import { domainError, err, ok, type Actor, type DomainError } from '@propsquare/shared-kernel';
import { auditDenialAfter, enter, notFound, versionConflict, type Entered } from './access';
import type {
  AssignmentRow,
  ChargeHeadRow,
  FeePlanLineRow,
  FeePlanRow,
  R,
  ReceivablesDeps,
  ReceivablesTx,
} from './ports';

/**
 * I4 slice 4: the billing catalogue. Charge heads (BIL-01), fee plans with their lines (BIL-02), assignments of a plan
 * to a unit, structure node, unit type, member or the members' property default (BIL-03), and the batched plan
 * resolution of BR-BIL-02 that the invoice run (slice 5) reads. Rules are pure in the domain; this file checks the
 * permission, the scope, the cross-context facts (read before any transaction opens) and writes each change with its
 * audit row in the same transaction. Free-text names are audited as labels; no amount is audited in clear beyond paise.
 */

export interface ChargeHeadDto extends ChargeHeadValues {
  readonly id: string;
  readonly version: number;
}

export interface FeePlanLineDto {
  readonly id: string;
  readonly sortOrder: number;
  readonly kind: PlanLineInput['kind'];
  readonly chargeHeadId: string;
  readonly amountMinor: bigint | null;
  readonly ratePerUnitMinor: bigint | null;
  readonly rateUom: 'sqft' | 'sqm' | null;
  readonly unitTypeId: string | null;
}

export interface FeePlanDto {
  readonly id: string;
  readonly name: string;
  readonly cycle: Cycle;
  readonly version: number;
  /** OQ-63: the property cycle is authoritative; a plan on another cycle is stored and reports this as false. */
  readonly cycleMatchesProperty: boolean;
  readonly lines: readonly FeePlanLineDto[];
}

export interface AssignmentDto {
  readonly id: string;
  readonly feePlanId: string;
  readonly targetType: AssignmentTarget;
  readonly targetId: string;
  readonly version: number;
}

export interface PlanResolutionDto {
  readonly units: readonly { readonly unitId: string; readonly resolution: Resolution }[];
  readonly members: readonly { readonly memberId: string; readonly resolution: Resolution }[];
}

export interface PlanPatch {
  readonly name?: unknown;
  readonly cycle?: unknown;
  readonly lines?: unknown;
}

export interface ChargeHeadPatch {
  readonly name?: unknown;
  readonly taxRateBp?: unknown;
  readonly hsnSac?: unknown;
  readonly ledgerCode?: unknown;
  readonly allocationPriority?: unknown;
}

const PROPERTY_CYCLE_DEFAULT: Cycle = DEFAULT_BILLING_SETTINGS.cycle;

const invalid = (field: string, message: string): DomainError =>
  domainError('VALIDATION_FAILED', 'Validation failed', [{ field, message }]);
const conflict = (field: string, message: string): DomainError =>
  domainError('CONFLICT', message, [{ field, message }]);
const nothingToChange = (): DomainError =>
  domainError('VALIDATION_FAILED', 'Validation failed', [{ field: 'body', message: 'nothing to change' }]);
const noneGiven = (patch: object): boolean => Object.values(patch).every((v) => v === undefined);

const chargeHeadDto = (row: ChargeHeadRow): ChargeHeadDto => ({
  id: row.id,
  name: row.name,
  taxRateBp: row.taxRateBp,
  hsnSac: row.hsnSac,
  ledgerCode: row.ledgerCode,
  allocationPriority: row.allocationPriority,
  version: row.version,
});

const lineDto = (row: FeePlanLineRow): FeePlanLineDto => ({
  id: row.id,
  sortOrder: row.sortOrder,
  kind: row.kind,
  chargeHeadId: row.chargeHeadId,
  amountMinor: row.amountMinor,
  ratePerUnitMinor: row.ratePerUnitMinor,
  rateUom: row.rateUom,
  unitTypeId: row.unitTypeId,
});

const assignmentDto = (row: AssignmentRow): AssignmentDto => ({
  id: row.id,
  feePlanId: row.feePlanId,
  targetType: row.targetType,
  targetId: row.targetId,
  version: row.version,
});

/** A stored line back as the input the domain validates (an edit that names no lines keeps them). */
const asPlanInput = (line: FeePlanLineRow): PlanLineInput => {
  switch (line.kind) {
    case 'fixed':
      return { kind: 'fixed', chargeHeadId: line.chargeHeadId, amountMinor: line.amountMinor ?? 0n };
    case 'per_area':
      return {
        kind: 'per_area',
        chargeHeadId: line.chargeHeadId,
        ratePerUnitMinor: line.ratePerUnitMinor ?? 0n,
        rateUom: line.rateUom ?? 'sqft',
      };
    case 'per_unit_type':
      return {
        kind: 'per_unit_type',
        chargeHeadId: line.chargeHeadId,
        unitTypeId: line.unitTypeId ?? '',
        amountMinor: line.amountMinor ?? 0n,
      };
  }
};

/** The stored form of a validated line (the sort order is its position). */
function lineRows(planId: string, lines: readonly PlanLineInput[], newId: () => string): FeePlanLineRow[] {
  return lines.map((l, i): FeePlanLineRow => {
    const base = {
      id: newId(),
      feePlanId: planId,
      sortOrder: i + 1,
      chargeHeadId: l.chargeHeadId,
      amountMinor: null,
      ratePerUnitMinor: null,
      rateUom: null,
      unitTypeId: null,
      deletedAt: null,
    };
    switch (l.kind) {
      case 'fixed':
        return { ...base, kind: 'fixed' as const, amountMinor: l.amountMinor };
      case 'per_area':
        return { ...base, kind: 'per_area' as const, ratePerUnitMinor: l.ratePerUnitMinor, rateUom: l.rateUom };
      case 'per_unit_type':
        return { ...base, kind: 'per_unit_type' as const, amountMinor: l.amountMinor, unitTypeId: l.unitTypeId };
    }
  });
}

export class CatalogueService {
  constructor(private readonly d: ReceivablesDeps) {}

  private scope(e: Entered, actor: Actor, propertyId: string) {
    return { tenantId: e.tenantId, propertyId, userId: actor.userId };
  }

  // ---------- BIL-01 charge heads ----------

  async listChargeHeads(
    actor: Actor,
    propertyId: string,
    page: { limit: number; cursor?: string | undefined },
    meta: RequestMeta,
  ): R<Page<ChargeHeadDto>> {
    const e = await enter(this.d, actor, propertyId, 'fee_plan:read', meta, { type: 'charge_head' });
    if (!e.ok) return e;
    return this.d.uow.run(this.scope(e.value, actor, propertyId), async (tx) => {
      const rows = await tx.chargeHeads.page(page);
      return ok({ items: rows.items.map(chargeHeadDto), nextCursor: rows.nextCursor });
    });
  }

  async getChargeHead(actor: Actor, propertyId: string, id: string, meta: RequestMeta): R<ChargeHeadDto> {
    const e = await enter(this.d, actor, propertyId, 'fee_plan:read', meta, { type: 'charge_head', id });
    if (!e.ok) return e;
    return auditDenialAfter(this.d, actor, 'fee_plan:read', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run(this.scope(e.value, actor, propertyId), async (tx) => {
          const row = await tx.chargeHeads.get(id);
          if (!row) return deny({ type: 'charge_head', id });
          return ok(chargeHeadDto(row));
        }),
      ),
    );
  }

  async createChargeHead(
    actor: Actor,
    propertyId: string,
    input: ChargeHeadPatchInput,
    meta: RequestMeta,
  ): R<ChargeHeadDto> {
    const e = await enter(this.d, actor, propertyId, 'fee_plan:create', meta, { type: 'charge_head' });
    if (!e.ok) return e;
    const values = chargeHeadValues(input);
    if (!values.ok) return values;
    return abortable(() =>
      this.d.uow.run(this.scope(e.value, actor, propertyId), async (tx) => {
        await this.assertChargeHeadFree(tx, values.value, null);
        const row: ChargeHeadRow = {
          id: this.d.ids.next(),
          tenantId: e.value.tenantId,
          propertyId,
          ...values.value,
          version: 1,
          deletedAt: null,
        };
        await tx.chargeHeads.insert(row, actor.userId);
        await tx.audit.record({
          ...auditBy(actor, meta),
          action: 'receivables.charge_head.created',
          entityType: 'charge_head',
          entityId: row.id,
          tenantId: e.value.tenantId,
          propertyId,
          after: this.headAudit(values.value),
        });
        return ok(chargeHeadDto(row));
      }),
    );
  }

  async updateChargeHead(
    actor: Actor,
    propertyId: string,
    id: string,
    patch: ChargeHeadPatch,
    expectedVersion: number,
    meta: RequestMeta,
  ): R<ChargeHeadDto> {
    const e = await enter(this.d, actor, propertyId, 'fee_plan:update', meta, { type: 'charge_head', id });
    if (!e.ok) return e;
    if (noneGiven(patch)) return err(nothingToChange());
    return auditDenialAfter(this.d, actor, 'fee_plan:update', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run(this.scope(e.value, actor, propertyId), async (tx) => {
          const current = await tx.chargeHeads.get(id);
          if (!current) return deny({ type: 'charge_head', id });
          if (current.version !== expectedVersion) abort(versionConflict());
          const merged = must(
            chargeHeadValues({
              name: patch.name ?? current.name,
              taxRateBp: patch.taxRateBp ?? current.taxRateBp,
              hsnSac: patch.hsnSac === undefined ? current.hsnSac : patch.hsnSac,
              ledgerCode: patch.ledgerCode === undefined ? current.ledgerCode : patch.ledgerCode,
              allocationPriority: patch.allocationPriority ?? current.allocationPriority,
            }),
          );
          await this.assertChargeHeadFree(tx, merged, id);
          const next: ChargeHeadRow = { ...current, ...merged, version: expectedVersion + 1 };
          if (!(await tx.chargeHeads.update(next, expectedVersion))) abort(versionConflict());
          await tx.audit.record({
            ...auditBy(actor, meta),
            action: 'receivables.charge_head.updated',
            entityType: 'charge_head',
            entityId: id,
            tenantId: e.value.tenantId,
            propertyId,
            before: this.headAudit(current),
            after: this.headAudit(merged),
          });
          return ok(chargeHeadDto(next));
        }),
      ),
    );
  }

  /** BIL-01: the name and the allocation priority are unique among the live heads of the property. */
  private async assertChargeHeadFree(tx: ReceivablesTx, v: ChargeHeadValues, exceptId: string | null): Promise<void> {
    for (const other of await tx.chargeHeads.listLive()) {
      if (other.id === exceptId) continue;
      if (other.name.toLowerCase() === v.name.toLowerCase())
        abort(conflict('name', 'A charge head with this name already exists in the property'));
      if (other.allocationPriority === v.allocationPriority)
        abort(conflict('allocationPriority', 'Another charge head already has this allocation priority'));
    }
  }

  private headAudit(v: Pick<ChargeHeadValues, 'name' | 'taxRateBp' | 'hsnSac' | 'ledgerCode' | 'allocationPriority'>) {
    return {
      name: v.name,
      taxRateBp: v.taxRateBp,
      hsnSac: v.hsnSac,
      ledgerCode: v.ledgerCode,
      allocationPriority: v.allocationPriority,
    };
  }

  /**
   * BIL-01 first billing setup: the property's template heads are copied once, in template order, when no head exists.
   * Called by the billing-settings write before its transaction opens; the transaction does the copy.
   */
  async copyTemplateChargeHeads(
    tx: ReceivablesTx,
    e: Entered,
    propertyId: string,
    template: readonly { readonly name: string; readonly taxRateBp: number; readonly taxCode: string | null }[],
  ): Promise<number> {
    if (template.length === 0) return 0;
    if ((await tx.chargeHeads.listLive()).length > 0) return 0;
    for (const [i, t] of template.entries()) {
      const values = must(
        chargeHeadValues({
          name: t.name,
          taxRateBp: t.taxRateBp,
          hsnSac: t.taxCode,
          ledgerCode: null,
          allocationPriority: i + 1,
        }),
      );
      const row: ChargeHeadRow = {
        id: this.d.ids.next(),
        tenantId: e.tenantId,
        propertyId,
        ...values,
        version: 1,
        deletedAt: null,
      };
      await tx.chargeHeads.insert(row, null);
    }
    return template.length;
  }

  // ---------- BIL-02 fee plans ----------

  async listFeePlans(
    actor: Actor,
    propertyId: string,
    query: { limit: number; cursor?: string | undefined; cycle?: Cycle | undefined },
    meta: RequestMeta,
  ): R<Page<FeePlanDto>> {
    const e = await enter(this.d, actor, propertyId, 'fee_plan:read', meta, { type: 'fee_plan' });
    if (!e.ok) return e;
    return this.d.uow.run(this.scope(e.value, actor, propertyId), async (tx) => {
      const page = await tx.feePlans.page({ limit: query.limit, cursor: query.cursor }, { cycle: query.cycle });
      const lines = await tx.feePlans.linesOf(page.items.map((p) => p.id));
      const propertyCycle = await this.propertyCycle(tx);
      return ok({
        items: page.items.map((p) => this.planDto(p, lines.get(p.id) ?? [], propertyCycle)),
        nextCursor: page.nextCursor,
      });
    });
  }

  async getFeePlan(actor: Actor, propertyId: string, id: string, meta: RequestMeta): R<FeePlanDto> {
    const e = await enter(this.d, actor, propertyId, 'fee_plan:read', meta, { type: 'fee_plan', id });
    if (!e.ok) return e;
    return auditDenialAfter(this.d, actor, 'fee_plan:read', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run(this.scope(e.value, actor, propertyId), async (tx) => {
          const plan = await tx.feePlans.get(id);
          if (!plan) return deny({ type: 'fee_plan', id });
          const lines = await tx.feePlans.linesOf([id]);
          return ok(this.planDto(plan, lines.get(id) ?? [], await this.propertyCycle(tx)));
        }),
      ),
    );
  }

  async createFeePlan(actor: Actor, propertyId: string, input: PlanPatchInput, meta: RequestMeta): R<FeePlanDto> {
    const e = await enter(this.d, actor, propertyId, 'fee_plan:create', meta, { type: 'fee_plan' });
    if (!e.ok) return e;
    const values = feePlanValues(input);
    if (!values.ok) return values;
    return abortable(() =>
      this.d.uow.run(this.scope(e.value, actor, propertyId), async (tx) => {
        await this.assertPlanFree(tx, values.value.name, null);
        await this.assertHeadsOfProperty(tx, values.value);
        const id = this.d.ids.next();
        const row: FeePlanRow = {
          id,
          tenantId: e.value.tenantId,
          propertyId,
          name: values.value.name,
          cycle: values.value.cycle,
          version: 1,
          deletedAt: null,
        };
        const lines = lineRows(id, values.value.lines, () => this.d.ids.next());
        await tx.feePlans.insert(row, lines, actor.userId);
        await tx.audit.record({
          ...auditBy(actor, meta),
          action: 'receivables.fee_plan.created',
          entityType: 'fee_plan',
          entityId: id,
          tenantId: e.value.tenantId,
          propertyId,
          after: { cycle: row.cycle, lineCount: lines.length },
        });
        return ok(this.planDto(row, lines, await this.propertyCycle(tx)));
      }),
    );
  }

  async updateFeePlan(
    actor: Actor,
    propertyId: string,
    id: string,
    patch: PlanPatch,
    expectedVersion: number,
    meta: RequestMeta,
  ): R<FeePlanDto> {
    const e = await enter(this.d, actor, propertyId, 'fee_plan:update', meta, { type: 'fee_plan', id });
    if (!e.ok) return e;
    if (noneGiven(patch)) return err(nothingToChange());
    return auditDenialAfter(this.d, actor, 'fee_plan:update', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run(this.scope(e.value, actor, propertyId), async (tx) => {
          const current = await tx.feePlans.get(id);
          if (!current) return deny({ type: 'fee_plan', id });
          if (current.version !== expectedVersion) abort(versionConflict());
          const stored = (await tx.feePlans.linesOf([id])).get(id) ?? [];
          const merged = must(
            feePlanValues({
              name: patch.name ?? current.name,
              cycle: patch.cycle ?? current.cycle,
              lines: patch.lines ?? stored.map(asPlanInput),
            }),
          );
          await this.assertPlanFree(tx, merged.name, id);
          if (patch.lines !== undefined) await this.assertHeadsOfProperty(tx, merged);
          const next: FeePlanRow = { ...current, name: merged.name, cycle: merged.cycle, version: expectedVersion + 1 };
          const newLines = patch.lines === undefined ? null : lineRows(id, merged.lines, () => this.d.ids.next());
          if (!(await tx.feePlans.update(next, expectedVersion, newLines, actor.userId))) abort(versionConflict());
          await tx.audit.record({
            ...auditBy(actor, meta),
            action: 'receivables.fee_plan.updated',
            entityType: 'fee_plan',
            entityId: id,
            tenantId: e.value.tenantId,
            propertyId,
            before: { cycle: current.cycle, lineCount: stored.length },
            after: { cycle: merged.cycle, lineCount: (newLines ?? stored).length },
          });
          const lines = newLines ?? stored;
          return ok(this.planDto(next, lines, await this.propertyCycle(tx)));
        }),
      ),
    );
  }

  /** Every head a line names must be a live head of this property (composite key in the database, checked here first). */
  private async assertHeadsOfProperty(tx: ReceivablesTx, v: FeePlanValues): Promise<void> {
    const heads = new Set((await tx.chargeHeads.listLive()).map((h) => h.id));
    for (const [i, line] of v.lines.entries())
      if (!heads.has(line.chargeHeadId))
        abort(invalid(`lines[${i}].chargeHeadId`, 'must name a charge head of this property'));
  }

  private async assertPlanFree(tx: ReceivablesTx, name: string, exceptId: string | null): Promise<void> {
    const other = await tx.feePlans.findLiveByName(name);
    if (other && other.id !== exceptId)
      abort(conflict('name', 'A fee plan with this name already exists in the property'));
  }

  private async propertyCycle(tx: ReceivablesTx): Promise<Cycle> {
    return ((await tx.settings.get())?.settings.cycle ?? PROPERTY_CYCLE_DEFAULT) as Cycle;
  }

  private planDto(plan: FeePlanRow, lines: readonly FeePlanLineRow[], propertyCycle: Cycle): FeePlanDto {
    return {
      id: plan.id,
      name: plan.name,
      cycle: plan.cycle,
      version: plan.version,
      cycleMatchesProperty: cycleMatchesProperty(plan.cycle, propertyCycle),
      lines: lines.map(lineDto),
    };
  }

  // ---------- BIL-03 assignments ----------

  async listAssignments(
    actor: Actor,
    propertyId: string,
    query: {
      limit: number;
      cursor?: string | undefined;
      targetType?: AssignmentTarget | undefined;
      feePlanId?: string | undefined;
    },
    meta: RequestMeta,
  ): R<Page<AssignmentDto>> {
    const e = await enter(this.d, actor, propertyId, 'fee_plan:read', meta, { type: 'fee_plan_assignment' });
    if (!e.ok) return e;
    return this.d.uow.run(this.scope(e.value, actor, propertyId), async (tx) => {
      const page = await tx.assignments.page(
        { limit: query.limit, cursor: query.cursor },
        { targetType: query.targetType, feePlanId: query.feePlanId },
      );
      return ok({ items: page.items.map(assignmentDto), nextCursor: page.nextCursor });
    });
  }

  /**
   * BIL-03: assigns a plan to one target. The target must exist in the property (checked through the published facts
   * before the transaction opens); a second live assignment for the same target is 409.
   */
  async createAssignment(
    actor: Actor,
    propertyId: string,
    input: { readonly feePlanId: unknown; readonly targetType: unknown; readonly targetId: unknown },
    meta: RequestMeta,
  ): R<AssignmentDto> {
    const e = await enter(this.d, actor, propertyId, 'fee_plan:create', meta, { type: 'fee_plan_assignment' });
    if (!e.ok) return e;
    if (typeof input.feePlanId !== 'string') return err(invalid('feePlanId', 'must be an id'));
    const target = assignmentValues(input, propertyId);
    if (!target.ok) return target;
    const exists = await this.targetExists(
      e.value.tenantId,
      propertyId,
      target.value.targetType,
      target.value.targetId,
    );
    if (exists === 'missing') return err(invalid('targetId', 'does not exist in this property'));
    if (exists === 'not_found') return err(notFound());
    const feePlanId = input.feePlanId;
    return abortable(() =>
      this.d.uow.run(this.scope(e.value, actor, propertyId), async (tx) => {
        if (!(await tx.feePlans.get(feePlanId))) abort(invalid('feePlanId', 'must name a fee plan of this property'));
        if (await tx.assignments.findLiveByTarget(target.value.targetType, target.value.targetId))
          abort(conflict('targetId', 'This target already has a live fee plan assignment'));
        const row: AssignmentRow = {
          id: this.d.ids.next(),
          tenantId: e.value.tenantId,
          propertyId,
          feePlanId,
          targetType: target.value.targetType,
          targetId: target.value.targetId,
          version: 1,
          deletedAt: null,
        };
        await tx.assignments.insert(row, actor.userId);
        await tx.audit.record({
          ...auditBy(actor, meta),
          action: 'receivables.fee_plan_assignment.created',
          entityType: 'fee_plan_assignment',
          entityId: row.id,
          tenantId: e.value.tenantId,
          propertyId,
          after: { feePlanId, targetType: row.targetType, targetId: row.targetId },
        });
        return ok(assignmentDto(row));
      }),
    );
  }

  /** BIL-03: DELETE soft-deletes the assignment, audited. */
  async deleteAssignment(actor: Actor, propertyId: string, id: string, meta: RequestMeta): R<{ readonly id: string }> {
    const e = await enter(this.d, actor, propertyId, 'fee_plan:delete', meta, { type: 'fee_plan_assignment', id });
    if (!e.ok) return e;
    return auditDenialAfter(this.d, actor, 'fee_plan:delete', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run(this.scope(e.value, actor, propertyId), async (tx) => {
          const row = await tx.assignments.get(id);
          if (!row) return deny({ type: 'fee_plan_assignment', id });
          if (!(await tx.assignments.softDelete(id, actor.userId))) abort(versionConflict());
          await tx.audit.record({
            ...auditBy(actor, meta),
            action: 'receivables.fee_plan_assignment.deleted',
            entityType: 'fee_plan_assignment',
            entityId: id,
            tenantId: e.value.tenantId,
            propertyId,
            before: { feePlanId: row.feePlanId, targetType: row.targetType, targetId: row.targetId },
          });
          return ok({ id });
        }),
      ),
    );
  }

  /**
   * The cross-context facts the target check reads, before the transaction opens. A unit or member the property does not
   * hold is a body error (VALIDATION_FAILED, field targetId). A structure node or unit type it does not hold is NOT_FOUND
   * (the coordinator's ruling for I4 slice 4). The property default for members is checked by the domain.
   */
  private async targetExists(
    tenantId: string,
    propertyId: string,
    type: AssignmentTarget,
    id: string,
  ): Promise<'ok' | 'missing' | 'not_found'> {
    if (type === 'unit')
      return (await this.d.parties.units(tenantId, propertyId, [id])).some((u) => u.id === id) ? 'ok' : 'missing';
    if (type === 'member')
      return (await this.d.parties.members(tenantId, propertyId, [id])).some((m) => m.id === id) ? 'ok' : 'missing';
    if (type === 'structure_node')
      return (await this.d.parties.structureNodeIds(tenantId, propertyId, [id])).includes(id) ? 'ok' : 'not_found';
    if (type === 'unit_type')
      return (await this.d.parties.unitTypeIds(tenantId, propertyId, [id])).includes(id) ? 'ok' : 'not_found';
    return 'ok';
  }

  // ---------- BR-BIL-02 resolution (batched) ----------

  /**
   * BR-BIL-02: the plan each unit and member resolves to, in one pass. One published unit-facts call, one transaction for
   * the live assignments, no per-subject lookup. A subject with no plan is an exception (NO_FEE_PLAN). Unknown unit ids
   * are not answered (they are not in the property).
   */
  async resolvePlans(
    actor: Actor,
    propertyId: string,
    input: { readonly unitIds: readonly string[]; readonly memberIds: readonly string[] },
    meta: RequestMeta,
  ): R<PlanResolutionDto> {
    const e = await enter(this.d, actor, propertyId, 'fee_plan:read', meta, { type: 'fee_plan_assignment' });
    if (!e.ok) return e;
    const facts = input.unitIds.length
      ? await this.d.parties.units(e.value.tenantId, propertyId, [...input.unitIds])
      : [];
    const subjects: ResolutionSubject[] = [
      ...facts.map((u) => ({ kind: 'unit' as const, unitId: u.id, unitTypeId: u.unitTypeId, ancestry: u.ancestry })),
      ...input.memberIds.map((memberId) => ({ kind: 'member' as const, memberId })),
    ];
    return this.d.uow.run(this.scope(e.value, actor, propertyId), async (tx) => {
      const live = await tx.assignments.listLive();
      const records: AssignmentRecord[] = live.map((a) => ({
        id: a.id,
        feePlanId: a.feePlanId,
        targetType: a.targetType,
        targetId: a.targetId,
      }));
      const results = resolvePlans(subjects, records);
      return ok({
        units: facts.map((u) => ({
          unitId: u.id,
          resolution: results.get(`unit:${u.id}`) ?? { ok: false, code: 'NO_FEE_PLAN' },
        })),
        members: input.memberIds.map((memberId) => ({
          memberId,
          resolution: results.get(`member:${memberId}`) ?? { ok: false, code: 'NO_FEE_PLAN' },
        })),
      });
    });
  }
}

/** The create input of a charge head (domain-validated). */
export type ChargeHeadPatchInput = Parameters<typeof chargeHeadValues>[0];
/** The create input of a fee plan (domain-validated). */
export type PlanPatchInput = Parameters<typeof feePlanValues>[0];
