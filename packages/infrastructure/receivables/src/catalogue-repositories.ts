import type { Page, PageRequest } from '@propsquare/application-kernel';
import type {
  AssignmentRepository,
  AssignmentRow,
  ChargeHeadRepository,
  ChargeHeadRow,
  FeePlanLineRow,
  FeePlanRepository,
  FeePlanRow,
} from '@propsquare/application-receivables';
import type { AssignmentTarget, Cycle } from '@propsquare/domain-receivables';
import { checkedCursor } from '@propsquare/platform';
import { and, asc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as s from './schema';

/**
 * I4 slice 4 repositories (BIL-01 to BIL-03). Every query is scoped to one tenant and property by its own filters, as
 * well as by the RLS context of the transaction (ADR-0004). Lists are keyset-paged on the id; a cursor is checked
 * before it reaches SQL (API-08). A replaced fee-plan line is soft-deleted in the same transaction as its replacement.
 */
type Db = NodePgDatabase;

const encodeCursor = (id: string) => Buffer.from(id).toString('base64url');
const decodeCursor = (cursor: string | undefined): string | null =>
  cursor ? (checkedCursor([Buffer.from(cursor, 'base64url').toString('utf8')], ['uuid'])?.[0] ?? null) : null;

function pageOf<R extends { id: string }, T>(rows: R[], limit: number, map: (row: R) => T): Page<T> {
  const shown = rows.slice(0, limit);
  const last = shown[shown.length - 1];
  return { items: shown.map(map), nextCursor: rows.length > limit && last ? encodeCursor(last.id) : null };
}

const toHead = (r: typeof s.chargeHead.$inferSelect): ChargeHeadRow => ({
  id: r.id,
  tenantId: r.tenantId,
  propertyId: r.propertyId,
  name: r.name,
  taxRateBp: r.taxRateBp,
  hsnSac: r.hsnSac,
  ledgerCode: r.ledgerCode,
  allocationPriority: r.allocationPriority,
  version: r.version,
  deletedAt: r.deletedAt,
});

const toPlan = (r: typeof s.feePlan.$inferSelect): FeePlanRow => ({
  id: r.id,
  tenantId: r.tenantId,
  propertyId: r.propertyId,
  name: r.name,
  cycle: r.cycle as Cycle,
  version: r.version,
  deletedAt: r.deletedAt,
});

const toLine = (r: typeof s.feePlanLine.$inferSelect): FeePlanLineRow => {
  const base = {
    id: r.id,
    feePlanId: r.feePlanId,
    sortOrder: r.sortOrder,
    chargeHeadId: r.chargeHeadId,
    amountMinor: r.amountMinor,
    ratePerUnitMinor: r.ratePerUnitMinor,
    rateUom: r.rateUom as FeePlanLineRow['rateUom'],
    unitTypeId: r.unitTypeId,
    deletedAt: r.deletedAt,
  };
  return { ...base, kind: r.kind as FeePlanLineRow['kind'] };
};

const toAssignment = (r: typeof s.feePlanAssignment.$inferSelect): AssignmentRow => ({
  id: r.id,
  tenantId: r.tenantId,
  propertyId: r.propertyId,
  feePlanId: r.feePlanId,
  targetType: r.targetType as AssignmentTarget,
  targetId: r.targetId,
  version: r.version,
  deletedAt: r.deletedAt,
});

export class DrizzleChargeHeadRepository implements ChargeHeadRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly userId: string | null = null,
  ) {}

  private live() {
    return and(
      eq(s.chargeHead.tenantId, this.tenantId),
      eq(s.chargeHead.propertyId, this.propertyId),
      isNull(s.chargeHead.deletedAt),
    );
  }

  async page(request: PageRequest): Promise<Page<ChargeHeadRow>> {
    const after = decodeCursor(request.cursor);
    const rows = await this.db
      .select()
      .from(s.chargeHead)
      .where(and(this.live(), after ? gt(s.chargeHead.id, after) : undefined))
      .orderBy(asc(s.chargeHead.id))
      .limit(request.limit + 1);
    return pageOf(rows, request.limit, toHead);
  }

  async get(id: string): Promise<ChargeHeadRow | null> {
    const [r] = await this.db
      .select()
      .from(s.chargeHead)
      .where(and(this.live(), eq(s.chargeHead.id, id)));
    return r ? toHead(r) : null;
  }

  /** I6 slice 1 (OQ-208, F7): the live heads of this tenant and property among the named ids, in one query. */
  async getMany(ids: readonly string[]): Promise<ChargeHeadRow[]> {
    if (ids.length === 0) return [];
    const rows = await this.db
      .select()
      .from(s.chargeHead)
      .where(and(this.live(), inArray(s.chargeHead.id, [...ids])))
      .orderBy(asc(s.chargeHead.id));
    return rows.map(toHead);
  }

  async listLive(): Promise<ChargeHeadRow[]> {
    const rows = await this.db
      .select()
      .from(s.chargeHead)
      .where(this.live())
      .orderBy(asc(s.chargeHead.allocationPriority), asc(s.chargeHead.id));
    return rows.map(toHead);
  }

  async insert(row: ChargeHeadRow, createdBy: string | null): Promise<void> {
    await this.db.insert(s.chargeHead).values({
      id: row.id,
      tenantId: this.tenantId,
      propertyId: this.propertyId,
      name: row.name,
      taxRateBp: row.taxRateBp,
      hsnSac: row.hsnSac,
      ledgerCode: row.ledgerCode,
      allocationPriority: row.allocationPriority,
      version: row.version,
      createdBy: createdBy ?? this.userId,
      updatedBy: createdBy ?? this.userId,
    });
  }

  /** Version-checked: the stored version must be the expected one; the row then takes `row.version`. */
  async update(row: ChargeHeadRow, expectedVersion: number): Promise<boolean> {
    const done = await this.db
      .update(s.chargeHead)
      .set({
        name: row.name,
        taxRateBp: row.taxRateBp,
        hsnSac: row.hsnSac,
        ledgerCode: row.ledgerCode,
        allocationPriority: row.allocationPriority,
        version: row.version,
        updatedAt: sql`now()`,
        updatedBy: this.userId,
      })
      .where(and(this.live(), eq(s.chargeHead.id, row.id), eq(s.chargeHead.version, expectedVersion)))
      .returning({ id: s.chargeHead.id });
    return done.length === 1;
  }
}

export class DrizzleFeePlanRepository implements FeePlanRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly userId: string | null = null,
  ) {}

  private live() {
    return and(
      eq(s.feePlan.tenantId, this.tenantId),
      eq(s.feePlan.propertyId, this.propertyId),
      isNull(s.feePlan.deletedAt),
    );
  }

  async page(request: PageRequest, filter: { readonly cycle?: Cycle | undefined }): Promise<Page<FeePlanRow>> {
    const after = decodeCursor(request.cursor);
    const rows = await this.db
      .select()
      .from(s.feePlan)
      .where(
        and(
          this.live(),
          filter.cycle ? eq(s.feePlan.cycle, filter.cycle) : undefined,
          after ? gt(s.feePlan.id, after) : undefined,
        ),
      )
      .orderBy(asc(s.feePlan.id))
      .limit(request.limit + 1);
    return pageOf(rows, request.limit, toPlan);
  }

  async listLive(): Promise<FeePlanRow[]> {
    const rows = await this.db.select().from(s.feePlan).where(this.live()).orderBy(asc(s.feePlan.id));
    return rows.map(toPlan);
  }

  async get(id: string): Promise<FeePlanRow | null> {
    const [r] = await this.db
      .select()
      .from(s.feePlan)
      .where(and(this.live(), eq(s.feePlan.id, id)));
    return r ? toPlan(r) : null;
  }

  async findLiveByName(name: string): Promise<FeePlanRow | null> {
    const [r] = await this.db
      .select()
      .from(s.feePlan)
      .where(and(this.live(), sql`lower(${s.feePlan.name}) = lower(${name})`));
    return r ? toPlan(r) : null;
  }

  async linesOf(planIds: readonly string[]): Promise<Map<string, FeePlanLineRow[]>> {
    const out = new Map<string, FeePlanLineRow[]>();
    if (planIds.length === 0) return out;
    const rows = await this.db
      .select()
      .from(s.feePlanLine)
      .where(
        and(
          eq(s.feePlanLine.tenantId, this.tenantId),
          eq(s.feePlanLine.propertyId, this.propertyId),
          isNull(s.feePlanLine.deletedAt),
          inArray(s.feePlanLine.feePlanId, [...planIds]),
        ),
      )
      .orderBy(asc(s.feePlanLine.sortOrder));
    for (const r of rows) {
      const list = out.get(r.feePlanId) ?? [];
      list.push(toLine(r));
      out.set(r.feePlanId, list);
    }
    return out;
  }

  async insert(row: FeePlanRow, lines: readonly FeePlanLineRow[], createdBy: string | null): Promise<void> {
    await this.db.insert(s.feePlan).values({
      id: row.id,
      tenantId: this.tenantId,
      propertyId: this.propertyId,
      name: row.name,
      cycle: row.cycle,
      version: row.version,
      createdBy: createdBy ?? this.userId,
      updatedBy: createdBy ?? this.userId,
    });
    await this.insertLines(lines, createdBy);
  }

  /**
   * Version-checked. With `lines` the live lines are soft-deleted first and the new ones inserted, in the same
   * transaction; the old lines stay in the table (a posted invoice snapshots its own lines, BR-BIL-03).
   */
  async update(
    row: FeePlanRow,
    expectedVersion: number,
    lines: readonly FeePlanLineRow[] | null,
    updatedBy: string | null,
  ): Promise<boolean> {
    const done = await this.db
      .update(s.feePlan)
      .set({
        name: row.name,
        cycle: row.cycle,
        version: row.version,
        updatedAt: sql`now()`,
        updatedBy: updatedBy ?? this.userId,
      })
      .where(and(this.live(), eq(s.feePlan.id, row.id), eq(s.feePlan.version, expectedVersion)))
      .returning({ id: s.feePlan.id });
    if (done.length !== 1) return false;
    if (lines !== null) {
      await this.db
        .update(s.feePlanLine)
        .set({ deletedAt: sql`now()`, updatedAt: sql`now()`, updatedBy: updatedBy ?? this.userId })
        .where(
          and(
            eq(s.feePlanLine.tenantId, this.tenantId),
            eq(s.feePlanLine.propertyId, this.propertyId),
            eq(s.feePlanLine.feePlanId, row.id),
            isNull(s.feePlanLine.deletedAt),
          ),
        );
      await this.insertLines(lines, updatedBy);
    }
    return true;
  }

  private async insertLines(lines: readonly FeePlanLineRow[], by: string | null): Promise<void> {
    if (lines.length === 0) return;
    await this.db.insert(s.feePlanLine).values(
      lines.map((l) => ({
        id: l.id,
        tenantId: this.tenantId,
        propertyId: this.propertyId,
        feePlanId: l.feePlanId,
        sortOrder: l.sortOrder,
        chargeHeadId: l.chargeHeadId,
        kind: l.kind,
        amountMinor: l.amountMinor,
        ratePerUnitMinor: l.ratePerUnitMinor,
        rateUom: l.rateUom,
        unitTypeId: l.unitTypeId,
        version: 1,
        createdBy: by ?? this.userId,
        updatedBy: by ?? this.userId,
      })),
    );
  }
}

export class DrizzleAssignmentRepository implements AssignmentRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly userId: string | null = null,
  ) {}

  private live() {
    return and(
      eq(s.feePlanAssignment.tenantId, this.tenantId),
      eq(s.feePlanAssignment.propertyId, this.propertyId),
      isNull(s.feePlanAssignment.deletedAt),
    );
  }

  async page(
    request: PageRequest,
    filter: { readonly targetType?: AssignmentTarget | undefined; readonly feePlanId?: string | undefined },
  ): Promise<Page<AssignmentRow>> {
    const after = decodeCursor(request.cursor);
    const rows = await this.db
      .select()
      .from(s.feePlanAssignment)
      .where(
        and(
          this.live(),
          filter.targetType ? eq(s.feePlanAssignment.targetType, filter.targetType) : undefined,
          filter.feePlanId ? eq(s.feePlanAssignment.feePlanId, filter.feePlanId) : undefined,
          after ? gt(s.feePlanAssignment.id, after) : undefined,
        ),
      )
      .orderBy(asc(s.feePlanAssignment.id))
      .limit(request.limit + 1);
    return pageOf(rows, request.limit, toAssignment);
  }

  async get(id: string): Promise<AssignmentRow | null> {
    const [r] = await this.db
      .select()
      .from(s.feePlanAssignment)
      .where(and(this.live(), eq(s.feePlanAssignment.id, id)));
    return r ? toAssignment(r) : null;
  }

  async listLive(): Promise<AssignmentRow[]> {
    const rows = await this.db.select().from(s.feePlanAssignment).where(this.live());
    return rows.map(toAssignment);
  }

  async findLiveByTarget(targetType: AssignmentTarget, targetId: string): Promise<AssignmentRow | null> {
    const [r] = await this.db
      .select()
      .from(s.feePlanAssignment)
      .where(
        and(this.live(), eq(s.feePlanAssignment.targetType, targetType), eq(s.feePlanAssignment.targetId, targetId)),
      );
    return r ? toAssignment(r) : null;
  }

  async insert(row: AssignmentRow, createdBy: string | null): Promise<void> {
    await this.db.insert(s.feePlanAssignment).values({
      id: row.id,
      tenantId: this.tenantId,
      propertyId: this.propertyId,
      feePlanId: row.feePlanId,
      targetType: row.targetType,
      targetId: row.targetId,
      version: row.version,
      createdBy: createdBy ?? this.userId,
      updatedBy: createdBy ?? this.userId,
    });
  }

  async softDelete(id: string, updatedBy: string | null): Promise<boolean> {
    const done = await this.db
      .update(s.feePlanAssignment)
      .set({
        deletedAt: sql`now()`,
        version: sql`${s.feePlanAssignment.version} + 1`,
        updatedAt: sql`now()`,
        updatedBy: updatedBy ?? this.userId,
      })
      .where(and(this.live(), eq(s.feePlanAssignment.id, id)))
      .returning({ id: s.feePlanAssignment.id });
    return done.length === 1;
  }
}
