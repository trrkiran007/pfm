import { Body, Controller, Delete, Get, Inject, Param, Patch, Post, Query } from '@nestjs/common';
import type { RequestMeta } from '@propsquare/application-kernel';
import {
  ChargeHeadItemParams,
  CreateChargeHeadBody,
  CreateFeePlanAssignmentBody,
  CreateFeePlanBody,
  FeePlanAssignmentItemParams,
  FeePlanAssignmentListQuery,
  FeePlanItemParams,
  FeePlanListQuery,
  ListParamsSchema,
  PatchChargeHeadBody,
  PatchFeePlanBody,
  ReadParamsSchema,
  ReceivablesParams,
} from '@propsquare/contracts';
import type { Actor } from '@propsquare/shared-kernel';
import type { FeePlanDto, FeePlanLineDto } from '@propsquare/application-receivables';
import { CurrentActor, Meta } from '../http/decorators';
import { parse, unwrap } from '../http/result';
import { pageInfo, parseList, shape } from '../http/shape';
import { SERVICES, type AppServices } from '../composition/tokens';

/** API-08 projection of a view: the shape helper takes plain records. */
function project<T extends object>(value: T, fields: Set<string>): Partial<T> {
  return shape(value as unknown as Record<string, unknown>, fields) as Partial<T>;
}

/** BR-MNY-01: paise leave the API as JSON integers (never above 2^53-1); the domain holds them as bigint. */
const toNumber = (v: bigint | null): number | null => (v === null ? null : Number(v));
const fromNumber = (v: number): bigint => BigInt(v);

/** C4: the paise on a plan are INR, as the invoice views state them (the one currency of MVP). */
const CURRENCY = 'INR' as const;

function lineView(l: FeePlanLineDto) {
  return {
    ...l,
    currency: CURRENCY,
    amountMinor: toNumber(l.amountMinor),
    ratePerUnitMinor: toNumber(l.ratePerUnitMinor),
  };
}

function planView(p: FeePlanDto) {
  return { ...p, currency: CURRENCY, lines: p.lines.map(lineView) };
}

type LineBody =
  | { kind: 'fixed'; chargeHeadId: string; amountMinor: number }
  | { kind: 'per_area'; chargeHeadId: string; ratePerUnitMinor: number; rateUom: 'sqft' | 'sqm' }
  | { kind: 'per_unit_type'; chargeHeadId: string; unitTypeId: string; amountMinor: number };

/** The request lines as the domain takes them (paise as bigint). */
function linesIn(lines: LineBody[]) {
  return lines.map((l) => {
    switch (l.kind) {
      case 'fixed':
        return { kind: 'fixed' as const, chargeHeadId: l.chargeHeadId, amountMinor: fromNumber(l.amountMinor) };
      case 'per_area':
        return {
          kind: 'per_area' as const,
          chargeHeadId: l.chargeHeadId,
          ratePerUnitMinor: fromNumber(l.ratePerUnitMinor),
          rateUom: l.rateUom,
        };
      case 'per_unit_type':
        return {
          kind: 'per_unit_type' as const,
          chargeHeadId: l.chargeHeadId,
          unitTypeId: l.unitTypeId,
          amountMinor: fromNumber(l.amountMinor),
        };
    }
  });
}

/**
 * I4 slice 4 catalogue (BIL-01 charge heads, BIL-02 fee plans with lines, BIL-03 assignments). Controllers parse, call the
 * use case and map the result; permissions, scope, the rules and every audit row live in the application layer (CLAUDE.md
 * section 4). No document number is a lookup key (ADR-0008). Catalogue writes carry no Idempotency-Key: they create no
 * money and no booking (CLAUDE.md section 8).
 */
@Controller({ path: 'properties', version: '1' })
export class ReceivablesCatalogueController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  /** BIL-01 / API-08: the charge heads of the property, a keyset page in id order. */
  @Get(':propertyId/charge-heads')
  async listChargeHeads(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ReceivablesParams, params);
    const q = parse(ListParamsSchema, query);
    const page = unwrap(
      await this.s.receivables.catalogue.listChargeHeads(
        actor,
        p.propertyId,
        { limit: q.limit, cursor: q.cursor },
        meta,
      ),
    );
    const fields = parseList(q.fields);
    return { items: page.items.map((x) => project(x, fields)), pageInfo: pageInfo(page.nextCursor) };
  }

  /** BIL-01: a charge head; the name and the allocation priority are unique among the live heads. */
  @Post(':propertyId/charge-heads')
  async createChargeHead(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ReceivablesParams, params);
    const b = parse(CreateChargeHeadBody, body);
    return unwrap(
      await this.s.receivables.catalogue.createChargeHead(
        actor,
        p.propertyId,
        {
          name: b.name,
          taxRateBp: b.taxRateBp,
          hsnSac: b.hsnSac ?? null,
          ledgerCode: b.ledgerCode ?? null,
          allocationPriority: b.allocationPriority,
        },
        meta,
      ),
    );
  }

  @Get(':propertyId/charge-heads/:chargeHeadId')
  async getChargeHead(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ChargeHeadItemParams, params);
    const q = parse(ReadParamsSchema, query);
    const head = unwrap(await this.s.receivables.catalogue.getChargeHead(actor, p.propertyId, p.chargeHeadId, meta));
    return project(head, parseList(q.fields));
  }

  /** BIL-01: version-checked; a PATCH that names no field is 400. */
  @Patch(':propertyId/charge-heads/:chargeHeadId')
  async updateChargeHead(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ChargeHeadItemParams, params);
    const b = parse(PatchChargeHeadBody, body);
    return unwrap(
      await this.s.receivables.catalogue.updateChargeHead(
        actor,
        p.propertyId,
        p.chargeHeadId,
        {
          name: b.name,
          taxRateBp: b.taxRateBp,
          hsnSac: b.hsnSac,
          ledgerCode: b.ledgerCode,
          allocationPriority: b.allocationPriority,
        },
        b.version,
        meta,
      ),
    );
  }

  /** BIL-02 / OQ-63 / API-08: the fee plans; their lines are embedded only with include=lines. */
  @Get(':propertyId/fee-plans')
  async listFeePlans(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ReceivablesParams, params);
    const q = parse(FeePlanListQuery, query);
    const page = unwrap(
      await this.s.receivables.catalogue.listFeePlans(
        actor,
        p.propertyId,
        { limit: q.limit, cursor: q.cursor, cycle: q.cycle, withLines: parseList(q.include).has('lines') },
        meta,
      ),
    );
    const fields = parseList(q.fields);
    const withLines = parseList(q.include).has('lines');
    return {
      items: page.items.map((x) => {
        const view = planView(x);
        const bare: Omit<typeof view, 'lines'> & { lines?: typeof view.lines } = { ...view };
        if (!withLines) delete bare.lines;
        return project(bare, fields);
      }),
      pageInfo: pageInfo(page.nextCursor),
    };
  }

  /** BIL-02: a plan with its lines in order; a line names a charge head of the property (400 otherwise). */
  @Post(':propertyId/fee-plans')
  async createFeePlan(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ReceivablesParams, params);
    const b = parse(CreateFeePlanBody, body);
    const plan = unwrap(
      await this.s.receivables.catalogue.createFeePlan(
        actor,
        p.propertyId,
        { name: b.name, cycle: b.cycle, lines: linesIn(b.lines) },
        meta,
      ),
    );
    return planView(plan);
  }

  @Get(':propertyId/fee-plans/:feePlanId')
  async getFeePlan(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(FeePlanItemParams, params);
    const q = parse(ReadParamsSchema, query);
    const plan = unwrap(await this.s.receivables.catalogue.getFeePlan(actor, p.propertyId, p.feePlanId, meta));
    return project(planView(plan), parseList(q.fields));
  }

  /** BIL-02: version-checked; lines given replace the live lines; a PATCH that names no field is 400. */
  @Patch(':propertyId/fee-plans/:feePlanId')
  async updateFeePlan(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(FeePlanItemParams, params);
    const b = parse(PatchFeePlanBody, body);
    const plan = unwrap(
      await this.s.receivables.catalogue.updateFeePlan(
        actor,
        p.propertyId,
        p.feePlanId,
        { name: b.name, cycle: b.cycle, lines: b.lines === undefined ? undefined : linesIn(b.lines) },
        b.version,
        meta,
      ),
    );
    return planView(plan);
  }

  /** BIL-03 / API-08: the live assignments of the property, a keyset page, filtered by target type and plan. */
  @Get(':propertyId/fee-plan-assignments')
  async listFeePlanAssignments(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ReceivablesParams, params);
    const q = parse(FeePlanAssignmentListQuery, query);
    const page = unwrap(
      await this.s.receivables.catalogue.listAssignments(
        actor,
        p.propertyId,
        { limit: q.limit, cursor: q.cursor, targetType: q.targetType, feePlanId: q.feePlanId },
        meta,
      ),
    );
    const fields = parseList(q.fields);
    return { items: page.items.map((x) => project(x, fields)), pageInfo: pageInfo(page.nextCursor) };
  }

  /** BIL-03: one live assignment per target; the target must exist in the property. */
  @Post(':propertyId/fee-plan-assignments')
  async createFeePlanAssignment(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ReceivablesParams, params);
    const b = parse(CreateFeePlanAssignmentBody, body);
    return unwrap(
      await this.s.receivables.catalogue.createAssignment(
        actor,
        p.propertyId,
        { feePlanId: b.feePlanId, targetType: b.targetType, targetId: b.targetId },
        meta,
      ),
    );
  }

  /** BIL-03: a soft delete, audited. */
  @Delete(':propertyId/fee-plan-assignments/:assignmentId')
  async deleteFeePlanAssignment(@CurrentActor() actor: Actor, @Param() params: unknown, @Meta() meta: RequestMeta) {
    const p = parse(FeePlanAssignmentItemParams, params);
    unwrap(await this.s.receivables.catalogue.deleteAssignment(actor, p.propertyId, p.assignmentId, meta));
    return { ok: true as const };
  }
}
