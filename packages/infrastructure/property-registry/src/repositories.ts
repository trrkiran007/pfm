import { checkedCursor, type CursorKind } from '@propsquare/platform';
import type { Page, PageRequest } from '@propsquare/application-kernel';
import type {
  AllotmentRepository,
  DrawRunRecord,
  DrawRunRepository,
  NodeFilter,
  ParkingRepository,
  ParkingSpaceRecord,
  StructureRepository,
  UnitFilter,
  UnitRepository,
  UnitTypeRepository,
} from '@propsquare/application-property-registry';
import type { IdGenerator } from '@propsquare/shared-kernel';
import {
  type Allotment,
  type EntitlementRow,
  type ParkingSpace,
  type StructureLevel,
  type StructureNode,
  type Unit,
  type UnitType,
} from '@propsquare/domain-property-registry';
import { and, asc, eq, gt, inArray, isNull, notExists, or, sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as s from './schema';

type Db = NodePgDatabase;

const encodeCursor = (parts: string[]) => Buffer.from(parts.join('\u0000')).toString('base64url');
const decodeCursor = (c: string | undefined, kinds: readonly CursorKind[]): string[] | null => {
  if (!c) return null;
  return checkedCursor(Buffer.from(c, 'base64url').toString('utf8').split('\u0000'), kinds);
};
const clampLimit = (n: number) => Math.min(Math.max(Math.trunc(n) || 50, 1), 200);
/** LIKE-free prefix match: the value is a bound parameter, never interpolated. */
const startsWith = (col: SQL | unknown, prefix: string) => sql`starts_with(lower(${col}), lower(${prefix}))`;

const toNode = (r: typeof s.structureNode.$inferSelect): StructureNode => ({
  id: r.id,
  tenantId: r.tenantId,
  propertyId: r.propertyId,
  parentId: r.parentId,
  level: r.level,
  name: r.name,
  sortIndex: r.sortIndex,
  displayLabel: r.displayLabel,
  kind: r.kind as StructureNode['kind'],
  path: r.path,
  areaX100: r.areaX100,
  version: r.version,
});

export class DrizzleStructureRepository implements StructureRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorUserId: string | null,
    private readonly ids: IdGenerator,
  ) {}

  async levels(): Promise<StructureLevel[]> {
    const rows = await this.db
      .select()
      .from(s.structureLevel)
      .where(eq(s.structureLevel.propertyId, this.propertyId))
      .orderBy(asc(s.structureLevel.level));
    return rows.map((r) => ({ level: r.level, name: r.name }));
  }

  async replaceLevels(levels: readonly StructureLevel[]): Promise<void> {
    await this.db.delete(s.structureLevel).where(eq(s.structureLevel.propertyId, this.propertyId));
    if (levels.length === 0) return;
    await this.db.insert(s.structureLevel).values(
      levels.map((l) => ({
        id: this.ids.next(),
        tenantId: this.tenantId,
        propertyId: this.propertyId,
        level: l.level,
        name: l.name,
        version: 1,
        createdBy: this.actorUserId,
        updatedBy: this.actorUserId,
      })),
    );
  }

  async nodeCountsByLevel(): Promise<Record<number, number>> {
    const rows = await this.db
      .select({ level: s.structureNode.level, n: sql<number>`count(*)::int` })
      .from(s.structureNode)
      .where(eq(s.structureNode.propertyId, this.propertyId))
      .groupBy(s.structureNode.level);
    return Object.fromEntries(rows.map((r) => [r.level, r.n]));
  }

  async node(id: string): Promise<StructureNode | null> {
    const [r] = await this.db
      .select()
      .from(s.structureNode)
      .where(and(eq(s.structureNode.id, id), eq(s.structureNode.propertyId, this.propertyId)));
    return r ? toNode(r) : null;
  }

  async allNodes(): Promise<StructureNode[]> {
    const rows = await this.db
      .select()
      .from(s.structureNode)
      .where(eq(s.structureNode.propertyId, this.propertyId))
      .orderBy(asc(s.structureNode.path));
    return rows.map(toNode);
  }

  async nodes(filter: NodeFilter, page: PageRequest): Promise<Page<StructureNode>> {
    const conds: SQL[] = [eq(s.structureNode.propertyId, this.propertyId)];
    if (filter.parentId === null) conds.push(isNull(s.structureNode.parentId));
    else if (filter.parentId) conds.push(eq(s.structureNode.parentId, filter.parentId));
    if (filter.level !== undefined) conds.push(eq(s.structureNode.level, filter.level));
    if (filter.pathPrefix) conds.push(sql`starts_with(${s.structureNode.path}, ${filter.pathPrefix})`);
    const rows = await this.db
      .select()
      .from(s.structureNode)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(
        asc(s.structureNode.level),
        asc(sql`coalesce(${s.structureNode.sortIndex}, 0)`),
        asc(s.structureNode.name),
        asc(s.structureNode.id),
      )
      .limit(clampLimit(page.limit));
    return { items: rows.map(toNode), nextCursor: null };
  }

  async insertNode(n: StructureNode): Promise<void> {
    await this.db.insert(s.structureNode).values({
      id: n.id,
      tenantId: n.tenantId,
      propertyId: n.propertyId,
      parentId: n.parentId,
      level: n.level,
      name: n.name,
      sortIndex: n.sortIndex,
      displayLabel: n.displayLabel,
      kind: n.kind,
      path: n.path,
      areaX100: n.areaX100,
      version: n.version,
      createdBy: this.actorUserId,
      updatedBy: this.actorUserId,
    });
  }

  async updateNode(n: StructureNode, expectedVersion: number): Promise<boolean> {
    const res = await this.db
      .update(s.structureNode)
      .set({
        name: n.name,
        kind: n.kind,
        areaX100: n.areaX100,
        version: n.version,
        updatedAt: new Date(),
        updatedBy: this.actorUserId,
      })
      .where(
        and(
          eq(s.structureNode.id, n.id),
          eq(s.structureNode.propertyId, this.propertyId),
          eq(s.structureNode.version, expectedVersion),
        ),
      )
      .returning({ id: s.structureNode.id });
    return res.length === 1;
  }
}

const toUnitType = (r: typeof s.unitType.$inferSelect): UnitType => ({
  id: r.id,
  tenantId: r.tenantId,
  propertyId: r.propertyId,
  name: r.name,
  kind: r.kind as UnitType['kind'],
  defaultFeePlanId: r.defaultFeePlanId,
  version: r.version,
});

export class DrizzleUnitTypeRepository implements UnitTypeRepository {
  constructor(
    private readonly db: Db,
    private readonly propertyId: string,
    private readonly actorUserId: string | null,
  ) {}

  async list(): Promise<UnitType[]> {
    return (
      await this.db
        .select()
        .from(s.unitType)
        .where(eq(s.unitType.propertyId, this.propertyId))
        .orderBy(asc(s.unitType.name), asc(s.unitType.id))
    ).map(toUnitType);
  }

  async get(id: string): Promise<UnitType | null> {
    const [r] = await this.db
      .select()
      .from(s.unitType)
      .where(and(eq(s.unitType.id, id), eq(s.unitType.propertyId, this.propertyId)));
    return r ? toUnitType(r) : null;
  }

  async insert(t: UnitType): Promise<void> {
    await this.db.insert(s.unitType).values({
      id: t.id,
      tenantId: t.tenantId,
      propertyId: t.propertyId,
      name: t.name,
      kind: t.kind,
      defaultFeePlanId: t.defaultFeePlanId,
      version: t.version,
      createdBy: this.actorUserId,
      updatedBy: this.actorUserId,
    });
  }

  async update(t: UnitType, expectedVersion: number): Promise<boolean> {
    const res = await this.db
      .update(s.unitType)
      .set({
        name: t.name,
        kind: t.kind,
        defaultFeePlanId: t.defaultFeePlanId,
        version: t.version,
        updatedAt: new Date(),
        updatedBy: this.actorUserId,
      })
      .where(
        and(
          eq(s.unitType.id, t.id),
          eq(s.unitType.propertyId, this.propertyId),
          eq(s.unitType.version, expectedVersion),
        ),
      )
      .returning({ id: s.unitType.id });
    return res.length === 1;
  }

  async unitCount(id: string): Promise<number> {
    const [r] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(s.unit)
      .where(and(eq(s.unit.unitTypeId, id), eq(s.unit.propertyId, this.propertyId)));
    return r?.n ?? 0;
  }
}

const toUnit = (r: typeof s.unit.$inferSelect): Unit => ({
  id: r.id,
  tenantId: r.tenantId,
  propertyId: r.propertyId,
  code: r.code,
  unitTypeId: r.unitTypeId,
  structureNodeId: r.structureNodeId,
  areaX100: r.areaX100,
  areaUom: r.areaUom as Unit['areaUom'],
  bedrooms: r.bedrooms,
  status: r.status as Unit['status'],
  customAttributes: r.customAttributes as Unit['customAttributes'],
  parentUnitId: r.parentUnitId,
  version: r.version,
});

export class DrizzleUnitRepository implements UnitRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorUserId: string | null,
  ) {}

  async get(id: string): Promise<Unit | null> {
    const [r] = await this.db
      .select()
      .from(s.unit)
      .where(and(eq(s.unit.id, id), eq(s.unit.propertyId, this.propertyId)));
    return r ? toUnit(r) : null;
  }

  async getMany(ids: readonly string[]): Promise<Unit[]> {
    if (ids.length === 0) return [];
    return (
      await this.db
        .select()
        .from(s.unit)
        .where(and(inArray(s.unit.id, [...ids]), eq(s.unit.propertyId, this.propertyId)))
    ).map(toUnit);
  }

  async list(filter: UnitFilter, page: PageRequest): Promise<Page<Unit>> {
    const limit = clampLimit(page.limit);
    const c = decodeCursor(page.cursor, ['text', 'uuid']);
    const conds: SQL[] = [eq(s.unit.propertyId, this.propertyId)];
    if (filter.excludeParking)
      conds.push(
        notExists(
          this.db.select({ x: s.parkingSpace.unitId }).from(s.parkingSpace).where(eq(s.parkingSpace.unitId, s.unit.id)),
        ),
      );
    if (filter.unitIds) {
      if (filter.unitIds.length === 0) conds.push(sql`false`);
      else conds.push(inArray(s.unit.id, [...filter.unitIds]));
    }
    if (filter.code) conds.push(startsWith(s.unit.code, filter.code));
    if (filter.unitTypeId) conds.push(eq(s.unit.unitTypeId, filter.unitTypeId));
    if (filter.status) conds.push(eq(s.unit.status, filter.status));
    if (filter.pathPrefix)
      conds.push(
        sql`exists (select 1 from ${s.structureNode} n where n.id = ${s.unit.structureNodeId} and starts_with(n.path, ${filter.pathPrefix}))`,
      );
    if (c) {
      const [lc, id] = c as [string, string];
      conds.push(
        or(sql`lower(${s.unit.code}) > ${lc}`, and(sql`lower(${s.unit.code}) = ${lc}`, gt(s.unit.id, id))) as SQL,
      );
    }
    const rows = await this.db
      .select()
      .from(s.unit)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(asc(sql`lower(${s.unit.code})`), asc(s.unit.id))
      .limit(limit + 1);
    const items = rows.slice(0, limit).map(toUnit);
    const last = rows[Math.min(rows.length, limit) - 1];
    return {
      items,
      nextCursor: rows.length > limit && last ? encodeCursor([last.code.toLowerCase(), last.id]) : null,
    };
  }

  async codes(): Promise<string[]> {
    const rows = await this.db.select({ code: s.unit.code }).from(s.unit).where(eq(s.unit.propertyId, this.propertyId));
    return rows.map((r) => r.code.toLowerCase());
  }

  async insert(u: Unit): Promise<void> {
    await this.db.insert(s.unit).values({
      id: u.id,
      tenantId: u.tenantId,
      propertyId: u.propertyId,
      code: u.code,
      unitTypeId: u.unitTypeId,
      structureNodeId: u.structureNodeId,
      areaX100: u.areaX100,
      areaUom: u.areaUom,
      bedrooms: u.bedrooms,
      status: u.status,
      customAttributes: { ...u.customAttributes },
      parentUnitId: u.parentUnitId,
      version: u.version,
      createdBy: this.actorUserId,
      updatedBy: this.actorUserId,
    });
  }

  async update(u: Unit, expectedVersion: number): Promise<boolean> {
    const res = await this.db
      .update(s.unit)
      .set({
        code: u.code,
        unitTypeId: u.unitTypeId,
        structureNodeId: u.structureNodeId,
        areaX100: u.areaX100,
        areaUom: u.areaUom,
        bedrooms: u.bedrooms,
        status: u.status,
        customAttributes: { ...u.customAttributes },
        parentUnitId: u.parentUnitId,
        version: u.version,
        updatedAt: new Date(),
        updatedBy: this.actorUserId,
      })
      .where(and(eq(s.unit.id, u.id), eq(s.unit.propertyId, this.propertyId), eq(s.unit.version, expectedVersion)))
      .returning({ id: s.unit.id });
    return res.length === 1;
  }

  async countForTenant(): Promise<number> {
    const [r] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(s.unit)
      .where(eq(s.unit.tenantId, this.tenantId));
    return r?.n ?? 0;
  }

  /** ORG-06 serialisation: one advisory lock per tenant, held until the transaction ends. */
  async lockTenantForLimits(): Promise<void> {
    await this.db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`units:${this.tenantId}`}, 0))`);
  }

  async lock(ids: readonly string[] | null): Promise<void> {
    if (ids !== null && ids.length === 0) return;
    const conds: SQL[] = [eq(s.unit.propertyId, this.propertyId)];
    if (ids !== null) conds.push(inArray(s.unit.id, [...ids]));
    await this.db
      .select({ id: s.unit.id })
      .from(s.unit)
      .where(and(...conds))
      .orderBy(asc(s.unit.id))
      .for('update');
  }

  async idsByCodes(codes: readonly string[]): Promise<Array<{ id: string; code: string }>> {
    if (codes.length === 0) return [];
    const rows = await this.db
      .select({ id: s.unit.id, code: s.unit.code })
      .from(s.unit)
      .where(and(eq(s.unit.propertyId, this.propertyId), inArray(sql`lower(${s.unit.code})`, [...codes])));
    return rows;
  }

  async existingIds(ids: readonly string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const rows = await this.db
      .select({ id: s.unit.id })
      .from(s.unit)
      .where(and(inArray(s.unit.id, [...ids]), eq(s.unit.propertyId, this.propertyId)));
    return rows.map((r) => r.id);
  }
}

const toSpace = (r: typeof s.parkingSpace.$inferSelect, towers: string[]): ParkingSpace => ({
  unitId: r.unitId,
  tenantId: r.tenantId,
  propertyId: r.propertyId,
  locationNodeId: r.locationNodeId,
  covered: r.covered,
  vehicle: r.vehicle as ParkingSpace['vehicle'],
  sizeLabel: r.sizeLabel,
  ev: r.ev,
  accessible: r.accessible,
  tandem: r.tandem,
  tandemPairKey: r.tandemPairKey,
  servingTowerIds: towers,
  status: r.status as ParkingSpace['status'],
  lockReason: r.lockReason as ParkingSpace['lockReason'],
  version: r.version,
});

export class DrizzleParkingRepository implements ParkingRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorUserId: string | null,
  ) {}

  private async towersOf(ids: readonly string[]): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    if (ids.length === 0) return out;
    const rows = await this.db
      .select()
      .from(s.parkingServingTag)
      .where(
        and(inArray(s.parkingServingTag.spaceUnitId, [...ids]), eq(s.parkingServingTag.propertyId, this.propertyId)),
      );
    for (const r of rows) out.set(r.spaceUnitId, [...(out.get(r.spaceUnitId) ?? []), r.towerNodeId]);
    return out;
  }

  async lockSpaces(unitIds: readonly string[] | null): Promise<void> {
    if (unitIds !== null && unitIds.length === 0) return;
    const conds: SQL[] = [eq(s.parkingSpace.propertyId, this.propertyId)];
    if (unitIds !== null) conds.push(inArray(s.parkingSpace.unitId, [...unitIds]));
    await this.db
      .select({ unitId: s.parkingSpace.unitId })
      .from(s.parkingSpace)
      .where(and(...conds))
      .orderBy(asc(s.parkingSpace.unitId))
      .for('update');
  }

  async getSpace(unitId: string, opts: { forUpdate?: boolean } = {}): Promise<ParkingSpaceRecord | null> {
    const base = this.db
      .select()
      .from(s.parkingSpace)
      .where(and(eq(s.parkingSpace.unitId, unitId), eq(s.parkingSpace.propertyId, this.propertyId)));
    const [row] = opts.forUpdate ? await base.for('update') : await base;
    if (!row) return null;
    const [u] = await this.db.select({ code: s.unit.code }).from(s.unit).where(eq(s.unit.id, unitId));
    const towers = (await this.towersOf([unitId])).get(unitId) ?? [];
    return { space: toSpace(row, towers), code: u?.code ?? '' };
  }

  async spaces(
    filter: { status?: string; servingTowerId?: string },
    page: PageRequest,
  ): Promise<Page<ParkingSpaceRecord>> {
    const limit = clampLimit(page.limit);
    const c = decodeCursor(page.cursor, ['text', 'uuid']);
    const conds: SQL[] = [eq(s.parkingSpace.propertyId, this.propertyId)];
    if (filter.status) conds.push(eq(s.parkingSpace.status, filter.status));
    if (filter.servingTowerId)
      conds.push(
        sql`exists (select 1 from ${s.parkingServingTag} t where t.space_unit_id = ${s.parkingSpace.unitId} and t.tower_node_id = ${filter.servingTowerId})`,
      );
    if (c) {
      const [lc, id] = c as [string, string];
      conds.push(
        or(
          sql`lower(${s.unit.code}) > ${lc}`,
          and(sql`lower(${s.unit.code}) = ${lc}`, gt(s.parkingSpace.unitId, id)),
        ) as SQL,
      );
    }
    const rows = await this.db
      .select({ space: s.parkingSpace, code: s.unit.code })
      .from(s.parkingSpace)
      .innerJoin(s.unit, eq(s.unit.id, s.parkingSpace.unitId))
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(asc(sql`lower(${s.unit.code})`), asc(s.parkingSpace.unitId))
      .limit(limit + 1);
    const pageRows = rows.slice(0, limit);
    const towers = await this.towersOf(pageRows.map((r) => r.space.unitId));
    const items = pageRows.map((r) => ({ space: toSpace(r.space, towers.get(r.space.unitId) ?? []), code: r.code }));
    const last = pageRows[pageRows.length - 1];
    return {
      items,
      nextCursor: rows.length > limit && last ? encodeCursor([last.code.toLowerCase(), last.space.unitId]) : null,
    };
  }

  async spaceUnitIds(): Promise<string[]> {
    const rows = await this.db
      .select({ unitId: s.parkingSpace.unitId })
      .from(s.parkingSpace)
      .where(eq(s.parkingSpace.propertyId, this.propertyId));
    return rows.map((r) => r.unitId);
  }

  async allSpaces(): Promise<ParkingSpaceRecord[]> {
    const rows = await this.db
      .select({ space: s.parkingSpace, code: s.unit.code })
      .from(s.parkingSpace)
      .innerJoin(s.unit, eq(s.unit.id, s.parkingSpace.unitId))
      .where(eq(s.parkingSpace.propertyId, this.propertyId))
      .orderBy(asc(s.unit.code));
    const towers = await this.towersOf(rows.map((r) => r.space.unitId));
    return rows.map((r) => ({ space: toSpace(r.space, towers.get(r.space.unitId) ?? []), code: r.code }));
  }

  async insertSpace(r: ParkingSpaceRecord): Promise<void> {
    const sp = r.space;
    await this.db.insert(s.parkingSpace).values({
      unitId: sp.unitId,
      tenantId: this.tenantId,
      propertyId: this.propertyId,
      locationNodeId: sp.locationNodeId,
      covered: sp.covered,
      vehicle: sp.vehicle,
      sizeLabel: sp.sizeLabel,
      ev: sp.ev,
      accessible: sp.accessible,
      tandem: sp.tandem,
      tandemPairKey: sp.tandemPairKey ?? null,
      status: sp.status,
      lockReason: sp.lockReason,
      version: sp.version,
      createdBy: this.actorUserId,
      updatedBy: this.actorUserId,
    });
    await this.setServingTowers(sp.unitId, sp.servingTowerIds);
  }

  async updateSpace(space: ParkingSpace, expectedVersion: number): Promise<boolean> {
    const res = await this.db
      .update(s.parkingSpace)
      .set({
        covered: space.covered,
        vehicle: space.vehicle,
        sizeLabel: space.sizeLabel,
        ev: space.ev,
        accessible: space.accessible,
        tandem: space.tandem,
        tandemPairKey: space.tandemPairKey ?? null,
        status: space.status,
        lockReason: space.lockReason,
        version: space.version,
        updatedAt: new Date(),
        updatedBy: this.actorUserId,
      })
      .where(
        and(
          eq(s.parkingSpace.unitId, space.unitId),
          eq(s.parkingSpace.propertyId, this.propertyId),
          eq(s.parkingSpace.version, expectedVersion),
        ),
      )
      .returning({ unitId: s.parkingSpace.unitId });
    return res.length === 1;
  }

  async setServingTowers(spaceUnitId: string, towerIds: readonly string[]): Promise<void> {
    await this.db
      .delete(s.parkingServingTag)
      .where(
        and(eq(s.parkingServingTag.spaceUnitId, spaceUnitId), eq(s.parkingServingTag.propertyId, this.propertyId)),
      );
    if (towerIds.length === 0) return;
    await this.db
      .insert(s.parkingServingTag)
      .values(
        towerIds.map((t) => ({ spaceUnitId, towerNodeId: t, tenantId: this.tenantId, propertyId: this.propertyId })),
      );
  }

  async entitlements(): Promise<EntitlementRow[]> {
    const rows = await this.db
      .select()
      .from(s.parkingEntitlement)
      .where(eq(s.parkingEntitlement.propertyId, this.propertyId));
    return rows.map((r) => ({
      scope: r.scope as EntitlementRow['scope'],
      scopeId: r.scopeId,
      spaces: r.spaces,
      requiresAccessible: r.requiresAccessible,
      requiresEv: r.requiresEv,
    }));
  }

  async replaceEntitlements(rows: readonly EntitlementRow[]): Promise<void> {
    await this.db.delete(s.parkingEntitlement).where(eq(s.parkingEntitlement.propertyId, this.propertyId));
    if (rows.length === 0) return;
    await this.db.insert(s.parkingEntitlement).values(
      rows.map((r) => ({
        tenantId: this.tenantId,
        propertyId: this.propertyId,
        scope: r.scope,
        scopeId: r.scopeId,
        spaces: r.spaces,
        requiresAccessible: r.requiresAccessible,
        requiresEv: r.requiresEv,
        updatedBy: this.actorUserId,
      })),
    );
  }
}

const toAllotment = (r: typeof s.parkingAllotment.$inferSelect): Allotment => ({
  id: r.id,
  tenantId: r.tenantId,
  propertyId: r.propertyId,
  spaceUnitId: r.spaceUnitId,
  unitId: r.unitId,
  drawRunId: r.drawRunId,
  source: r.source as Allotment['source'],
  reason: r.reason,
  allottedAt: r.allottedAt,
  releasedAt: r.releasedAt,
  releaseReason: r.releaseReason,
  version: r.version,
});

export class DrizzleAllotmentRepository implements AllotmentRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorUserId: string | null,
  ) {}

  async get(id: string, opts: { forUpdate?: boolean } = {}): Promise<Allotment | null> {
    const base = this.db
      .select()
      .from(s.parkingAllotment)
      .where(and(eq(s.parkingAllotment.id, id), eq(s.parkingAllotment.propertyId, this.propertyId)));
    const [r] = opts.forUpdate ? await base.for('update') : await base;
    return r ? toAllotment(r) : null;
  }

  async activeAll(): Promise<Allotment[]> {
    return (
      await this.db
        .select()
        .from(s.parkingAllotment)
        .where(and(eq(s.parkingAllotment.propertyId, this.propertyId), isNull(s.parkingAllotment.releasedAt)))
        .orderBy(asc(s.parkingAllotment.id))
    ).map(toAllotment);
  }

  async activeForSpace(spaceUnitId: string): Promise<Allotment | null> {
    const [r] = await this.db
      .select()
      .from(s.parkingAllotment)
      .where(
        and(
          eq(s.parkingAllotment.spaceUnitId, spaceUnitId),
          eq(s.parkingAllotment.propertyId, this.propertyId),
          isNull(s.parkingAllotment.releasedAt),
        ),
      );
    return r ? toAllotment(r) : null;
  }

  async activeForSpaces(spaceUnitIds: readonly string[]): Promise<Allotment[]> {
    if (spaceUnitIds.length === 0) return [];
    return (
      await this.db
        .select()
        .from(s.parkingAllotment)
        .where(
          and(
            inArray(s.parkingAllotment.spaceUnitId, [...spaceUnitIds]),
            eq(s.parkingAllotment.propertyId, this.propertyId),
            isNull(s.parkingAllotment.releasedAt),
          ),
        )
    ).map(toAllotment);
  }

  async list(filter: { activeOnly: boolean; unitId?: string }, page: PageRequest): Promise<Page<Allotment>> {
    const limit = clampLimit(page.limit);
    const c = decodeCursor(page.cursor, ['uuid']);
    const conds: SQL[] = [eq(s.parkingAllotment.propertyId, this.propertyId)];
    if (filter.activeOnly) conds.push(isNull(s.parkingAllotment.releasedAt));
    if (filter.unitId) conds.push(eq(s.parkingAllotment.unitId, filter.unitId));
    if (c) conds.push(gt(s.parkingAllotment.id, c[0] as string));
    const rows = await this.db
      .select()
      .from(s.parkingAllotment)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(asc(s.parkingAllotment.id))
      .limit(limit + 1);
    const items = rows.slice(0, limit).map(toAllotment);
    const last = items[items.length - 1];
    return { items, nextCursor: rows.length > limit && last ? encodeCursor([last.id]) : null };
  }

  async insert(a: Allotment): Promise<void> {
    await this.db.insert(s.parkingAllotment).values({
      id: a.id,
      tenantId: this.tenantId,
      propertyId: this.propertyId,
      spaceUnitId: a.spaceUnitId,
      unitId: a.unitId,
      drawRunId: a.drawRunId,
      source: a.source,
      reason: a.reason,
      allottedAt: a.allottedAt,
      releasedAt: a.releasedAt,
      releaseReason: a.releaseReason,
      version: a.version,
      createdBy: this.actorUserId,
      updatedBy: this.actorUserId,
    });
  }

  async update(a: Allotment, expectedVersion: number): Promise<boolean> {
    const res = await this.db
      .update(s.parkingAllotment)
      .set({
        releasedAt: a.releasedAt,
        releaseReason: a.releaseReason,
        version: a.version,
        updatedBy: this.actorUserId,
      })
      .where(
        and(
          eq(s.parkingAllotment.id, a.id),
          eq(s.parkingAllotment.propertyId, this.propertyId),
          eq(s.parkingAllotment.version, expectedVersion),
          isNull(s.parkingAllotment.releasedAt),
        ),
      )
      .returning({ id: s.parkingAllotment.id });
    return res.length === 1;
  }

  async atTime(asOf: Date, unitIds: readonly string[] | null): Promise<Allotment[]> {
    if (unitIds !== null && unitIds.length === 0) return [];
    const conds: SQL[] = [
      eq(s.parkingAllotment.propertyId, this.propertyId),
      sql`${s.parkingAllotment.allottedAt} <= ${asOf}`,
      or(isNull(s.parkingAllotment.releasedAt), sql`${s.parkingAllotment.releasedAt} > ${asOf}`) as SQL,
    ];
    if (unitIds !== null) conds.push(inArray(s.parkingAllotment.unitId, [...unitIds]));
    return (
      await this.db
        .select()
        .from(s.parkingAllotment)
        .where(and(...conds))
        .orderBy(asc(s.parkingAllotment.id))
    ).map(toAllotment);
  }
}

export class DrizzleDrawRunRepository implements DrawRunRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorUserId: string | null,
  ) {}

  private toRun(r: typeof s.parkingAllotmentRun.$inferSelect): DrawRunRecord {
    return {
      id: r.id,
      tenantId: r.tenantId,
      propertyId: r.propertyId,
      status: r.status as DrawRunRecord['status'],
      algorithm: r.algorithm,
      seed: r.seed,
      rules: r.rules as DrawRunRecord['rules'],
      snapshot: r.snapshot,
      result: r.result,
      excludedUnitIds: r.excludedUnitIds as string[],
      createdAt: r.createdAt.toISOString(),
      confirmedAt: r.confirmedAt ? r.confirmedAt.toISOString() : null,
    };
  }

  async get(id: string, opts: { forUpdate?: boolean } = {}): Promise<DrawRunRecord | null> {
    const base = this.db
      .select()
      .from(s.parkingAllotmentRun)
      .where(and(eq(s.parkingAllotmentRun.id, id), eq(s.parkingAllotmentRun.propertyId, this.propertyId)));
    const [r] = opts.forUpdate ? await base.for('update') : await base;
    return r ? this.toRun(r) : null;
  }

  async insert(run: DrawRunRecord): Promise<void> {
    await this.db.insert(s.parkingAllotmentRun).values({
      id: run.id,
      tenantId: this.tenantId,
      propertyId: this.propertyId,
      status: run.status,
      algorithm: run.algorithm,
      seed: run.seed,
      rules: run.rules,
      snapshot: run.snapshot,
      result: run.result,
      excludedUnitIds: [...run.excludedUnitIds],
      createdAt: new Date(run.createdAt),
      createdBy: this.actorUserId,
      version: 1,
    });
  }

  async confirm(run: DrawRunRecord): Promise<void> {
    await this.db
      .update(s.parkingAllotmentRun)
      .set({
        status: 'confirmed',
        rules: run.rules,
        result: run.result,
        excludedUnitIds: [...run.excludedUnitIds],
        confirmedAt: run.confirmedAt ? new Date(run.confirmedAt) : new Date(),
        confirmedBy: this.actorUserId,
        version: 2,
      })
      .where(
        and(
          eq(s.parkingAllotmentRun.id, run.id),
          eq(s.parkingAllotmentRun.propertyId, this.propertyId),
          eq(s.parkingAllotmentRun.status, 'previewed'),
        ),
      );
  }
}
