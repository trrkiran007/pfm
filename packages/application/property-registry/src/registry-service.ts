import {
  abortable,
  activeTenant,
  appError,
  AppErrorCodes,
  auditBy,
  guard,
  must,
  notFoundLogged,
  type Page,
  type PageRequest,
  type RequestMeta,
} from '@propsquare/application-kernel';
import {
  allotSpace,
  createAllotment,
  createStructureNode,
  createUnit,
  createUnitRecord,
  createUnitType,
  DRAW_ALGORITHM_VERSION,
  expandFloorRange,
  floorLabel,
  formatArea,
  freeSpace,
  lockSpace,
  parseFloorLabel,
  pathIds,
  planAllotmentImport,
  planUnitImport,
  previewNumbering,
  releaseAllotment,
  resolveEntitlement,
  rollUpAreas,
  runDraw,
  setEntitlements,
  setServingTowers,
  setSpaceAttributes,
  setStructureLevels,
  swapAllotments,
  unlockSpace,
  UNIT_IMPORT_HEADERS,
  updateStructureNode,
  updateUnit,
  updateUnitType,
  validateManualAllotment,
  flatMatchesSpace,
  type Allotment,
  type DrawFlat,
  type DrawRules,
  type DrawSnapshot,
  type DrawSpace,
  type EntitlementRow,
  type LockReason,
  type NodeKind,
  type ParkingSpace,
  type StructureLevel,
  type StructureNode,
  type Unit,
  type UnitStatus,
  type UnitType,
  type UnitKind,
  type VehicleType,
} from '@propsquare/domain-property-registry';
import {
  authorize,
  domainError,
  err,
  ok,
  type Actor,
  parseCsv,
  renderCsv,
  type DomainError,
  type Permission,
  type Result,
} from '@propsquare/shared-kernel';
import { PropertyRegistryEvents } from './events';
import type { DrawRunRecord, OccupantRef, ParkingSpaceRecord, RegistryDeps, RegistryTx, UnitInvoiceRef } from './ports';

type R<T> = Promise<Result<T, DomainError>>;

const versionConflict = () =>
  appError(AppErrorCodes.VERSION_CONFLICT, 'The record was changed by someone else; reload and retry');
const invalid = (field: string, message: string) =>
  domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [{ field, message }]);
const notFound = () => domainError(AppErrorCodes.NOT_FOUND, 'Not found');
/**
 * B2: the draw-relevant part of a snapshot, normalised so that order and renames do not matter. A confirm compares
 * the stored snapshot with a fresh one read under the locks; any difference makes the preview stale.
 */
function drawInputs(snap: DrawSnapshot): string {
  const byUnit = <T extends { unitId: string }>(a: T, b: T) => (a.unitId < b.unitId ? -1 : a.unitId > b.unitId ? 1 : 0);
  return JSON.stringify({
    towerIds: [...snap.towerIds].sort(),
    flats: [...snap.flats].sort(byUnit).map((f) => ({
      unitId: f.unitId,
      towerId: f.towerId,
      required: f.required,
      requiresAccessible: f.requiresAccessible,
      requiresEv: f.requiresEv,
    })),
    spaces: [...snap.spaces].sort(byUnit).map((x) => ({
      unitId: x.unitId,
      status: x.status,
      accessible: x.accessible,
      ev: x.ev,
      tandem: x.tandem,
      tandemPairKey: x.tandemPairKey ?? null,
      locationNodeId: x.locationNodeId,
      servingTowerIds: [...x.servingTowerIds].sort(),
    })),
  });
}

const staleDraw = () =>
  appError(AppErrorCodes.DRAW_STALE, 'The flats, entitlements or spaces changed after the preview; run the draw again');

const PLAN_LIMIT = (limit: number) =>
  appError(AppErrorCodes.PLAN_LIMIT_REACHED, `The plan allows at most ${limit} units`, [{ limit }]);

/** Node with its own area and the area rolled up from its descendants (PRP-13). */
export interface NodeView {
  readonly node: StructureNode;
  readonly rolledUpAreaX100: bigint;
}

export interface GenerationPlan {
  readonly floorsToCreate: readonly string[];
  readonly floorsExisting: readonly string[];
  readonly skippedBasementFloors: readonly string[];
  readonly codes: readonly { readonly code: string; readonly floorLabel: string; readonly position: number }[];
  readonly collisions: readonly { readonly code: string; readonly reason: string }[];
}

export interface GenerateStructureInput {
  readonly towerNodeId: string;
  readonly floors: string;
  readonly skipFloors?: readonly string[];
  readonly kind?: NodeKind;
  readonly units?: {
    readonly unitTypeId: string;
    readonly pattern: string;
    readonly positionsPerFloor: number;
    readonly skipPositions?: readonly number[];
  } | null;
}

export interface GenerateParkingInput {
  readonly towerNodeIds: readonly string[];
  readonly levels: string;
  readonly skipLevels?: readonly string[];
  readonly unitTypeId: string;
  readonly pattern: string;
  readonly positionsPerLevel: number;
  readonly skipPositions?: readonly number[];
  readonly defaults?: {
    readonly covered?: boolean;
    readonly vehicle?: VehicleType;
    readonly ev?: boolean;
    readonly accessible?: boolean;
    readonly tandem?: boolean;
  };
}

export interface SpaceUpdate {
  readonly lock?: { readonly reason: LockReason } | null;
  readonly unlock?: boolean;
  readonly attributes?: {
    readonly covered?: boolean;
    readonly vehicle?: VehicleType;
    readonly sizeLabel?: string | null;
    readonly ev?: boolean;
    readonly accessible?: boolean;
    readonly tandem?: boolean;
  };
  readonly servingTowerIds?: readonly string[];
}

export interface ImportOutcome {
  readonly dryRun: boolean;
  readonly total: number;
  readonly valid: number;
  readonly created: number;
  readonly errors: readonly { readonly line: number; readonly field?: string; readonly message: string }[];
}

/** One draw snapshot row set, as stored with the run. */
type StoredSnapshot = DrawSnapshot;

/**
 * Property registry use cases (PRP, PRK). Every method authorises in the application layer (BR-ACC-01)
 * before touching data; every write records audit and outbox entries in the same transaction.
 * Writes that count against the plan run in a tenant-scoped transaction so the count is tenant-wide
 * (ORG-06); the property was authorised above.
 */
export class PropertyRegistryService {
  constructor(private readonly d: RegistryDeps) {}

  // ---------------- Structure (PRP-01, PRP-09..13) ----------------

  async getLevels(actor: Actor, propertyId: string, meta: RequestMeta): R<StructureLevel[]> {
    const t = await this.access(actor, propertyId, 'structure:read', meta, 'structure-level');
    if (!t.ok) return t;
    return ok(await this.read(t.value, propertyId, actor, (tx) => tx.structure.levels()));
  }

  async setLevels(actor: Actor, propertyId: string, levels: StructureLevel[], meta: RequestMeta): R<StructureLevel[]> {
    const t = await this.access(actor, propertyId, 'structure:update', meta, 'structure-level');
    if (!t.ok) return t;
    return abortable(() =>
      this.write(t.value, propertyId, actor, meta, async (tx) => {
        const current = await tx.structure.levels();
        const counts = await tx.structure.nodeCountsByLevel();
        const next = must(setStructureLevels(current, levels, counts));
        await tx.structure.replaceLevels(next);
        await tx.audit.record({
          ...auditBy(actor, meta),
          action: 'property-registry.structure-levels.set',
          entityType: 'structure_level',
          entityId: null,
          tenantId: t.value,
          propertyId,
          before: { levels: current },
          after: { levels: next },
        });
        return ok(next);
      }),
    );
  }

  async listNodes(
    actor: Actor,
    propertyId: string,
    filter: { parentId?: string | null; level?: number },
    meta: RequestMeta,
  ): R<NodeView[]> {
    const t = await this.access(actor, propertyId, 'structure:read', meta, 'structure-node');
    if (!t.ok) return t;
    return ok(
      await this.read(t.value, propertyId, actor, async (tx) => {
        const all = await tx.structure.allNodes();
        const sums = rollUpAreas(all);
        const page = await tx.structure.nodes(filter, { limit: 1000 });
        return page.items.map((node) => ({ node, rolledUpAreaX100: sums.get(node.id) ?? 0n }));
      }),
    );
  }

  async getNode(actor: Actor, propertyId: string, nodeId: string, meta: RequestMeta): R<NodeView> {
    const t = await this.access(actor, propertyId, 'structure:read', meta, 'structure-node', nodeId);
    if (!t.ok) return t;
    const found = await this.read(t.value, propertyId, actor, async (tx) => {
      const node = await tx.structure.node(nodeId);
      if (!node) return null;
      const sums = rollUpAreas(await tx.structure.allNodes());
      return { node, rolledUpAreaX100: sums.get(node.id) ?? 0n };
    });
    return found
      ? ok(found)
      : this.notFoundFor(actor, 'structure:read', t.value, propertyId, 'structure-node', nodeId, meta);
  }

  async createNode(
    actor: Actor,
    propertyId: string,
    input: { parentId?: string | null; name: string; kind?: NodeKind; floorLabel?: string; areaX100?: bigint | null },
    meta: RequestMeta,
  ): R<StructureNode> {
    const t = await this.access(actor, propertyId, 'structure:create', meta, 'structure-node');
    if (!t.ok) return t;
    return abortable(() =>
      this.write(t.value, propertyId, actor, meta, async (tx) => {
        const levels = await tx.structure.levels();
        let parent: StructureNode | null = null;
        if (input.parentId) {
          parent = await tx.structure.node(input.parentId);
          if (!parent) return err(invalid('parentId', 'is not a node of this property'));
        }
        const node = must(
          createStructureNode({ id: this.d.ids.next(), tenantId: t.value, propertyId }, levels, parent, {
            name: input.name,
            ...(input.kind ? { kind: input.kind } : {}),
            ...(input.floorLabel !== undefined ? { floorLabel: input.floorLabel } : {}),
            ...(input.areaX100 !== undefined ? { areaX100: input.areaX100 } : {}),
          }),
        );
        await tx.structure.insertNode(node);
        await tx.audit.record({
          ...auditBy(actor, meta),
          action: 'property-registry.structure-node.created',
          entityType: 'structure_node',
          entityId: node.id,
          tenantId: t.value,
          propertyId,
          after: nodeAudit(node),
        });
        return ok(node);
      }),
    );
  }

  async updateNode(
    actor: Actor,
    propertyId: string,
    nodeId: string,
    patch: { name?: string; kind?: NodeKind; areaX100?: bigint | null },
    expectedVersion: number,
    meta: RequestMeta,
  ): R<StructureNode> {
    const t = await this.access(actor, propertyId, 'structure:update', meta, 'structure-node', nodeId);
    if (!t.ok) return t;
    const result = await abortable(() =>
      this.write(t.value, propertyId, actor, meta, async (tx) => {
        const before = await tx.structure.node(nodeId);
        if (!before) return err(notFound());
        if (before.version !== expectedVersion) return err(versionConflict());
        const after = must(updateStructureNode(before, patch));
        // PRP-11: a node that already holds flats (or other non-parking units) cannot become a basement.
        if (after.kind === 'basement' && before.kind !== 'basement') {
          const held = await tx.units.list({ pathPrefix: before.path, excludeParking: true }, { limit: 1 });
          if (held.items.length > 0) return err(invalid('kind', 'a basement holds parking only; move its flats first'));
        }
        if (!(await tx.structure.updateNode(after, expectedVersion))) return err(versionConflict());
        await tx.audit.record({
          ...auditBy(actor, meta),
          action: 'property-registry.structure-node.updated',
          entityType: 'structure_node',
          entityId: nodeId,
          tenantId: t.value,
          propertyId,
          before: nodeAudit(before),
          after: nodeAudit(after),
        });
        return ok(after);
      }),
    );
    if (!result.ok && result.error.code === AppErrorCodes.NOT_FOUND)
      return this.notFoundFor(actor, 'structure:update', t.value, propertyId, 'structure-node', nodeId, meta);
    return result;
  }

  /** PRP-12: preview (nothing written) or apply a floor range with units per floor in one transaction. */
  async generateStructure(
    actor: Actor,
    propertyId: string,
    input: GenerateStructureInput,
    mode: 'preview' | 'apply',
    meta: RequestMeta,
  ): R<GenerationPlan | { created: { floors: number; units: number } }> {
    const t = await this.access(
      actor,
      propertyId,
      mode === 'preview' ? 'structure:read' : 'structure:create',
      meta,
      'structure-node',
      input.towerNodeId,
    );
    if (!t.ok) return t;
    if (mode === 'preview')
      return this.read(t.value, propertyId, actor, (tx) => this.planGeneration(tx, input, propertyId));
    const limit = await this.d.limits.unitLimit(t.value);
    return abortable(() =>
      this.write(
        t.value,
        propertyId,
        actor,
        meta,
        async (tx) => {
          const plan = await this.planGeneration(tx, input, propertyId);
          if (!plan.ok) return plan;
          const p = plan.value;
          if (p.collisions.length > 0)
            return err(
              appError(
                AppErrorCodes.CONFLICT,
                'Some codes already exist; preview and change the pattern',
                p.collisions.map((c) => ({ ...c })),
              ),
            );
          if (limit !== null) {
            await tx.units.lockTenantForLimits();
            const current = await tx.units.countForTenant();
            if (current + p.codes.length > limit) return err(PLAN_LIMIT(limit));
          }
          const tower = await tx.structure.node(input.towerNodeId);
          if (!tower) return err(invalid('towerNodeId', 'is not a node of this property'));
          const levels = await tx.structure.levels();
          const floors = must(expandFloorRange(input.floors));
          const skip = new Set(input.skipFloors?.map((l) => must(parseFloorLabel(l))) ?? []);
          let created = 0;
          for (const f of floors) {
            if (skip.has(f)) continue;
            const label = floorLabel(f);
            if (p.floorsExisting.includes(label)) continue;
            const node = must(
              createStructureNode({ id: this.d.ids.next(), tenantId: t.value, propertyId }, levels, tower, {
                name: label,
                floorLabel: label,
                ...(input.kind && f >= 0 ? { kind: input.kind } : {}),
              }),
            );
            await tx.structure.insertNode(node);
            created++;
          }
          const nodesNow = await tx.structure.allNodes();
          const byLabel = new Map(
            nodesNow.filter((n) => n.parentId === tower.id && n.displayLabel).map((n) => [n.displayLabel as string, n]),
          );
          let units = 0;
          if (input.units && p.codes.length > 0) {
            const unitType = must(await this.unitTypeOf(tx, input.units.unitTypeId));
            for (const c of p.codes) {
              const node = byLabel.get(c.floorLabel) ?? null;
              const unit = must(
                createUnitRecord(
                  this.d.ids.next(),
                  { tenantId: t.value, propertyId },
                  { code: c.code, unitTypeId: unitType.id, structureNodeId: node?.id ?? null },
                  {
                    unitType,
                    node,
                    parent: null,
                  },
                ),
              );
              await this.insertUnit(tx, unit, actor, meta, t.value, propertyId);
              units++;
            }
          }
          await tx.audit.record({
            ...auditBy(actor, meta),
            action: 'property-registry.structure.generated',
            entityType: 'structure_node',
            entityId: tower.id,
            tenantId: t.value,
            propertyId,
            after: { floorsCreated: created, unitsCreated: units },
          });
          return ok({ created: { floors: created, units } });
        },
        true,
      ),
    );
  }

  // ---------------- Unit types and units (PRP-02, PRP-03, PRP-05, PRP-14) ----------------

  async listUnitTypes(actor: Actor, propertyId: string, meta: RequestMeta): R<UnitType[]> {
    const t = await this.access(actor, propertyId, 'structure:read', meta, 'unit-type');
    if (!t.ok) return t;
    return ok(await this.read(t.value, propertyId, actor, (tx) => tx.unitTypes.list()));
  }

  async createUnitType(
    actor: Actor,
    propertyId: string,
    input: { name: string; kind: UnitKind; defaultFeePlanId?: string | null },
    meta: RequestMeta,
  ): R<UnitType> {
    const t = await this.access(actor, propertyId, 'structure:create', meta, 'unit-type');
    if (!t.ok) return t;
    return abortable(() =>
      this.write(t.value, propertyId, actor, meta, async (tx) => {
        const type = must(createUnitType(this.d.ids.next(), { tenantId: t.value, propertyId }, input));
        if (await this.unitTypeNameTaken(tx, type.name, null))
          return err(invalid('name', 'is already used by another unit type of this property'));
        await tx.unitTypes.insert(type);
        await tx.audit.record({
          ...auditBy(actor, meta),
          action: 'property-registry.unit-type.created',
          entityType: 'unit_type',
          entityId: type.id,
          tenantId: t.value,
          propertyId,
          after: { name: type.name, kind: type.kind },
        });
        return ok(type);
      }),
    );
  }

  async updateUnitType(
    actor: Actor,
    propertyId: string,
    typeId: string,
    patch: { name?: string; kind?: UnitKind; defaultFeePlanId?: string | null },
    expectedVersion: number,
    meta: RequestMeta,
  ): R<UnitType> {
    const t = await this.access(actor, propertyId, 'structure:update', meta, 'unit-type', typeId);
    if (!t.ok) return t;
    const result = await abortable(() =>
      this.write(t.value, propertyId, actor, meta, async (tx) => {
        const before = await tx.unitTypes.get(typeId);
        if (!before) return err(notFound());
        if (before.version !== expectedVersion) return err(versionConflict());
        if (patch.kind !== undefined && patch.kind !== before.kind && (await tx.unitTypes.unitCount(typeId)) > 0)
          return err(appError(AppErrorCodes.INVALID_STATE, 'A unit type with units cannot change kind'));
        const after = must(updateUnitType(before, patch));
        if (
          after.name.toLowerCase() !== before.name.toLowerCase() &&
          (await this.unitTypeNameTaken(tx, after.name, typeId))
        )
          return err(invalid('name', 'is already used by another unit type of this property'));
        if (!(await tx.unitTypes.update(after, expectedVersion))) return err(versionConflict());
        await tx.audit.record({
          ...auditBy(actor, meta),
          action: 'property-registry.unit-type.updated',
          entityType: 'unit_type',
          entityId: typeId,
          tenantId: t.value,
          propertyId,
          before: { name: before.name, kind: before.kind },
          after: { name: after.name, kind: after.kind },
        });
        return ok(after);
      }),
    );
    if (!result.ok && result.error.code === AppErrorCodes.NOT_FOUND)
      return this.notFoundFor(actor, 'structure:update', t.value, propertyId, 'unit-type', typeId, meta);
    return result;
  }

  async listUnits(
    actor: Actor,
    propertyId: string,
    filter: {
      code?: string;
      structureNodeId?: string;
      unitTypeId?: string;
      status?: UnitStatus;
      occupantName?: string;
    },
    page: PageRequest,
    meta: RequestMeta,
  ): R<Page<Unit>> {
    const t = await this.access(actor, propertyId, 'structure:read', meta, 'unit');
    if (!t.ok) return t;
    // PRP-06 occupant-name filter: unit ids come from residency (another context) through a port.
    const occupantName = filter.occupantName?.trim() ?? '';
    if (occupantName) {
      // m3: occupant names are residency data; structure:read alone does not reveal them.
      if (!this.occupantsPermitted(actor, t.value, propertyId))
        return err(
          domainError(AppErrorCodes.FORBIDDEN, 'You do not have permission for this action', [
            { permission: 'member:read' },
          ]),
        );
      if (!(await this.d.modules.isEnabled(t.value, propertyId, 'members')))
        return err(
          domainError(AppErrorCodes.MODULE_DISABLED, 'The members module is not enabled for this property', [
            { module: 'members' },
          ]),
        );
    }
    const unitIds = occupantName
      ? await this.d.occupants.unitIdsByOccupantName(t.value, propertyId, occupantName)
      : null;
    return ok(
      await this.read(t.value, propertyId, actor, async (tx) => {
        let pathPrefix: string | undefined;
        if (filter.structureNodeId) {
          const node = await tx.structure.node(filter.structureNodeId);
          if (!node) return { items: [], nextCursor: null } as Page<Unit>;
          pathPrefix = node.path;
        }
        return tx.units.list(
          {
            excludeParking: true,
            ...(filter.code ? { code: filter.code } : {}),
            ...(pathPrefix ? { pathPrefix } : {}),
            ...(filter.unitTypeId ? { unitTypeId: filter.unitTypeId } : {}),
            ...(filter.status ? { status: filter.status } : {}),
            ...(unitIds !== null ? { unitIds } : {}),
          },
          page,
        );
      }),
    );
  }

  async getUnit(actor: Actor, propertyId: string, unitId: string, meta: RequestMeta): R<Unit> {
    const t = await this.access(actor, propertyId, 'structure:read', meta, 'unit', unitId);
    if (!t.ok) return t;
    const u = await this.read(t.value, propertyId, actor, (tx) => tx.units.get(unitId));
    return u ? ok(u) : this.notFoundFor(actor, 'structure:read', t.value, propertyId, 'unit', unitId, meta);
  }

  /**
   * PRP-07: the unit with its occupants and history (residency); dues and activity sections arrive in I4-I7.
   * m3: occupants are returned only with member:read and the members module; otherwise the list is empty and
   * occupantsVisible is false.
   */
  async getUnitDetail(
    actor: Actor,
    propertyId: string,
    unitId: string,
    meta: RequestMeta,
  ): R<{
    unit: Unit;
    occupants: OccupantRef[];
    occupantsVisible: boolean;
    invoices: UnitInvoiceRef[];
    invoicesVisible: boolean;
    invoicesHasMore: boolean;
  }> {
    const unit = await this.getUnit(actor, propertyId, unitId, meta);
    if (!unit.ok) return unit;
    const visible =
      this.occupantsPermitted(actor, unit.value.tenantId, propertyId) &&
      (await this.d.modules.isEnabled(unit.value.tenantId, propertyId, 'members'));
    const occupants = visible ? await this.d.occupants.occupantsOfUnit(unit.value.tenantId, propertyId, unitId) : [];
    // PRP-07: one published call for this unit, and only for an actor who holds invoice:read unrestricted in the property.
    let invoicesVisible =
      this.invoicesPermitted(actor, unit.value.tenantId, propertyId) &&
      this.d.invoices !== undefined &&
      (await this.d.modules.isEnabled(unit.value.tenantId, propertyId, 'billing'));
    let invoices: UnitInvoiceRef[] = [];
    let invoicesHasMore = false;
    if (invoicesVisible && this.d.invoices) {
      try {
        const page = await this.d.invoices.invoicesOfUnits(unit.value.tenantId, propertyId, [unitId]);
        invoices = [...page.invoices];
        invoicesHasMore = page.unitsWithMore.includes(unitId);
      } catch {
        // m5 (PRP-07): a failed read of receivables degrades the unit detail (invoicesVisible false); it never fails it.
        invoicesVisible = false;
        invoices = [];
      }
    }
    return ok({ unit: unit.value, occupants, occupantsVisible: visible, invoices, invoicesVisible, invoicesHasMore });
  }

  /** m3 / BR-ACC-01: member:read is held unrestricted by the actor in this tenant and property. */
  private occupantsPermitted(actor: Actor, tenantId: string, propertyId: string): boolean {
    const decision = authorize(actor, 'member:read', { tenantId, propertyId });
    return decision.ok && decision.value.unrestricted;
  }

  /** PRP-07 / BR-ACC-01: invoice:read is held unrestricted by the actor in this tenant and property. */
  private invoicesPermitted(actor: Actor, tenantId: string, propertyId: string): boolean {
    const decision = authorize(actor, 'invoice:read', { tenantId, propertyId });
    return decision.ok && decision.value.unrestricted;
  }

  async createUnitRecord(
    actor: Actor,
    propertyId: string,
    input: {
      code: string;
      unitTypeId: string;
      structureNodeId: string | null;
      area?: string | null;
      areaUom?: 'sqft' | 'sqm' | null;
      bedrooms?: number | null;
      status?: UnitStatus;
      customAttributes?: Record<string, unknown>;
      parentUnitId?: string | null;
    },
    meta: RequestMeta,
  ): R<Unit> {
    const t = await this.access(actor, propertyId, 'structure:create', meta, 'unit');
    if (!t.ok) return t;
    const limit = await this.d.limits.unitLimit(t.value);
    return abortable(() =>
      this.write(
        t.value,
        propertyId,
        actor,
        meta,
        async (tx) => {
          if (limit !== null) {
            await tx.units.lockTenantForLimits();
            if ((await tx.units.countForTenant()) + 1 > limit) return err(PLAN_LIMIT(limit));
          }
          const taken = await tx.units.codes();
          if (taken.includes(input.code.trim().toLowerCase()))
            return err(invalid('code', 'is already used in this property'));
          const unitType = must(await this.unitTypeOf(tx, input.unitTypeId));
          const node = input.structureNodeId ? await tx.structure.node(input.structureNodeId) : null;
          if (input.structureNodeId && !node) return err(invalid('structureNodeId', 'is not a node of this property'));
          const parent = input.parentUnitId ? await tx.units.get(input.parentUnitId) : null;
          const unit = must(
            createUnit(this.d.ids.next(), { tenantId: t.value, propertyId }, input, { unitType, node, parent }),
          );
          await this.insertUnit(tx, unit, actor, meta, t.value, propertyId);
          return ok(unit);
        },
        true,
      ),
    );
  }

  async updateUnitRecord(
    actor: Actor,
    propertyId: string,
    unitId: string,
    patch: {
      code?: string;
      unitTypeId?: string;
      structureNodeId?: string | null;
      area?: string | null;
      areaUom?: 'sqft' | 'sqm' | null;
      bedrooms?: number | null;
      status?: UnitStatus;
      customAttributes?: Record<string, unknown>;
      parentUnitId?: string | null;
    },
    expectedVersion: number,
    meta: RequestMeta,
  ): R<Unit> {
    const t = await this.access(actor, propertyId, 'structure:update', meta, 'unit', unitId);
    if (!t.ok) return t;
    const result = await abortable(() =>
      this.write(t.value, propertyId, actor, meta, async (tx) => {
        const before = await tx.units.get(unitId);
        if (!before) return err(notFound());
        if (before.version !== expectedVersion) return err(versionConflict());
        if (
          patch.code !== undefined &&
          (await tx.units.codes()).includes(patch.code.trim().toLowerCase()) &&
          patch.code.trim().toLowerCase() !== before.code.toLowerCase()
        )
          return err(invalid('code', 'is already used in this property'));
        const typeId = patch.unitTypeId ?? before.unitTypeId;
        const unitType = must(await this.unitTypeOf(tx, typeId));
        const nodeId = patch.structureNodeId === undefined ? before.structureNodeId : patch.structureNodeId;
        const node = nodeId ? await tx.structure.node(nodeId) : null;
        if (nodeId && !node) return err(invalid('structureNodeId', 'is not a node of this property'));
        const parent = patch.parentUnitId ? await tx.units.get(patch.parentUnitId) : null;
        if (patch.parentUnitId && !parent) return err(invalid('parentUnitId', 'is not a unit of this property'));
        // PRP-14: a unit is not its own parent and the parent chain never loops back to it.
        if (patch.parentUnitId === unitId) return err(invalid('parentUnitId', 'a unit cannot be its own parent'));
        for (let up = parent, hops = 0; up?.parentUnitId && hops < 100; hops++) {
          if (up.parentUnitId === unitId) return err(invalid('parentUnitId', 'would make the units their own parents'));
          up = await tx.units.get(up.parentUnitId);
        }
        const after = must(updateUnit(before, patch, { unitType, node, parent }));
        if (!(await tx.units.update(after, expectedVersion))) return err(versionConflict());
        await tx.audit.record({
          ...auditBy(actor, meta),
          action: 'property-registry.unit.updated',
          entityType: 'unit',
          entityId: unitId,
          tenantId: t.value,
          propertyId,
          before: unitAudit(before),
          after: unitAudit(after),
        });
        await tx.outbox.append({
          type: PropertyRegistryEvents.UnitUpdated,
          tenantId: t.value,
          propertyId,
          aggregateId: unitId,
          payload: { version: after.version, status: after.status },
        });
        return ok(after);
      }),
    );
    if (!result.ok && result.error.code === AppErrorCodes.NOT_FOUND)
      return this.notFoundFor(actor, 'structure:update', t.value, propertyId, 'unit', unitId, meta);
    return result;
  }

  /** PRP-04: CSV import of units. Dry run validates and writes nothing; otherwise valid rows load. */
  async importUnits(
    actor: Actor,
    propertyId: string,
    csvText: string,
    dryRun: boolean,
    meta: RequestMeta,
  ): R<ImportOutcome> {
    const t = await this.access(actor, propertyId, 'structure:create', meta, 'unit');
    if (!t.ok) return t;
    const parsed = parseCsv(csvText);
    if (!parsed.ok) return parsed;
    const limit = await this.d.limits.unitLimit(t.value);
    const body = async (tx: RegistryTx): Promise<Result<ImportOutcome, DomainError>> => {
      const types = await tx.unitTypes.list();
      const nodes = await tx.structure.allNodes();
      const pathOf = (n: StructureNode) => {
        const names: string[] = [];
        let cur: StructureNode | undefined = n;
        const byId = new Map(nodes.map((x) => [x.id, x]));
        while (cur) {
          names.unshift(cur.name);
          cur = cur.parentId ? byId.get(cur.parentId) : undefined;
        }
        return names.join('/');
      };
      const plan = planUnitImport(parsed.value, {
        unitTypeByName: new Map(types.map((x) => [x.name.toLowerCase(), { id: x.id, kind: x.kind }])),
        nodeByPath: new Map(nodes.map((n) => [pathOf(n).toLowerCase(), { id: n.id, kind: n.kind }])),
        takenCodes: new Set(await tx.units.codes()),
      });
      const base = { dryRun, total: parsed.value.rows.length, valid: plan.valid.length, errors: plan.errors };
      if (dryRun) return ok({ ...base, created: 0 });
      if (plan.valid.length === 0) return ok({ ...base, created: 0 });
      if (limit !== null) {
        await tx.units.lockTenantForLimits();
        if ((await tx.units.countForTenant()) + plan.valid.length > limit) return err(PLAN_LIMIT(limit));
      }
      const tenantScope = { tenantId: t.value, propertyId };
      const nodeById = new Map(nodes.map((n) => [n.id, n]));
      const typeById = new Map(types.map((x) => [x.id, x]));
      for (const row of plan.valid) {
        const unit: Unit = {
          id: this.d.ids.next(),
          tenantId: tenantScope.tenantId,
          propertyId: tenantScope.propertyId,
          code: row.code,
          unitTypeId: row.unitTypeId,
          structureNodeId: row.structureNodeId,
          areaX100: row.areaX100,
          areaUom: row.areaUom,
          bedrooms: row.bedrooms,
          status: row.status,
          customAttributes: {},
          parentUnitId: null,
          version: 1,
        };
        void nodeById;
        void typeById;
        await this.insertUnit(tx, unit, actor, meta, t.value, propertyId);
      }
      await tx.audit.record({
        ...auditBy(actor, meta),
        action: 'property-registry.unit.imported',
        entityType: 'unit',
        entityId: null,
        tenantId: t.value,
        propertyId,
        after: { total: base.total, created: plan.valid.length, rejected: plan.errors.length },
      });
      return ok({ ...base, created: plan.valid.length });
    };
    return dryRun
      ? this.read(t.value, propertyId, actor, body)
      : abortable(() => this.write(t.value, propertyId, actor, meta, body, true));
  }

  /** PRP-04: downloadable template (formula-safe); header and one example row. */
  /** PRP-04: the template is static, but like every route of the property it is authorised first (BR-ACC-01, ORG-04). */
  async unitImportTemplate(actor: Actor, propertyId: string, meta: RequestMeta): R<string> {
    const t = await this.access(actor, propertyId, 'structure:read', meta, 'unit');
    if (!t.ok) return t;
    return ok(renderCsv([...UNIT_IMPORT_HEADERS], [['A-101', 'Flat', 'Tower A/5', '1250.50', 'sqft', '3', 'vacant']]));
  }

  // ---------------- Parking (PRK-01..08, PRK-10) ----------------

  async listSpaces(
    actor: Actor,
    propertyId: string,
    filter: { status?: string; servingTowerId?: string },
    page: PageRequest,
    meta: RequestMeta,
  ): R<Page<ParkingSpaceRecord>> {
    const t = await this.access(actor, propertyId, 'structure:read', meta, 'unit', null, 'parking');
    if (!t.ok) return t;
    return ok(await this.read(t.value, propertyId, actor, (tx) => tx.parking.spaces(filter, page)));
  }

  /** PRK-10: spaces per basement level from a pattern, with default serving tags (flag prk.bulk_generation). */
  async generateSpaces(
    actor: Actor,
    propertyId: string,
    input: GenerateParkingInput,
    mode: 'preview' | 'apply',
    meta: RequestMeta,
  ): R<GenerationPlan | { created: number }> {
    const t = await this.access(
      actor,
      propertyId,
      mode === 'preview' ? 'structure:read' : 'structure:create',
      meta,
      'unit',
      null,
      'parking',
    );
    if (!t.ok) return t;
    const enabled = await this.d.flags.isEnabled(t.value, 'prk.bulk_generation');
    if (!enabled) return err(domainError(AppErrorCodes.FEATURE_DISABLED, 'This feature is not enabled'));
    const limit = await this.d.limits.unitLimit(t.value);
    const body = async (tx: RegistryTx): Promise<Result<GenerationPlan | { created: number }, DomainError>> => {
      const towers = await Promise.all(input.towerNodeIds.map((id) => tx.structure.node(id)));
      if (towers.some((x) => x === null)) return err(invalid('towerNodeIds', 'must be nodes of this property'));
      const unitType = must(await this.unitTypeOf(tx, input.unitTypeId));
      if (unitType.kind !== 'parking') return err(invalid('unitTypeId', 'must be a parking unit type'));
      const nodes = await tx.structure.allNodes();
      const levels = must(expandFloorRange(input.levels));
      const skip = new Set((input.skipLevels ?? []).map((l) => must(parseFloorLabel(l))));
      const usable = levels.filter((f) => !skip.has(f) && f < 0);
      const skippedNonBasement = levels.filter((f) => f >= 0).map(floorLabel);
      const existingCodes = await tx.units.codes();
      const primaryTower = towers[0] as StructureNode;
      const preview = must(
        previewNumbering({
          pattern: input.pattern,
          tower: primaryTower.name,
          floors: usable,
          positionsPerFloor: input.positionsPerLevel,
          skipFloors: [],
          skipPositions: input.skipPositions ?? [],
          existingCodes,
        }),
      );
      const plan: GenerationPlan = {
        floorsToCreate: [],
        floorsExisting: usable.map(floorLabel),
        skippedBasementFloors: skippedNonBasement,
        codes: preview.codes.map((c) => ({ code: c.code, floorLabel: c.floorLabel, position: c.position })),
        collisions: preview.collisions.map((c) => ({ code: c.code, reason: c.reason })),
      };
      if (mode === 'preview') return ok(plan);
      if (plan.collisions.length > 0)
        return err(appError(AppErrorCodes.CONFLICT, 'Some codes already exist', [...plan.collisions]));
      if (limit !== null) {
        await tx.units.lockTenantForLimits();
        if ((await tx.units.countForTenant()) + plan.codes.length > limit) return err(PLAN_LIMIT(limit));
      }
      const defaults = {
        covered: true,
        vehicle: 'car' as VehicleType,
        ev: false,
        accessible: false,
        tandem: false,
        ...input.defaults,
      };
      let created = 0;
      for (const c of preview.codes) {
        const floor = usable.find((f) => floorLabel(f) === c.floorLabel) as number;
        const location = nodes.find(
          (n) => n.sortIndex === floor && towers.some((tw) => tw && pathIds(n.path).includes(tw.id)),
        );
        if (!location) return err(invalid('levels', `basement floor ${c.floorLabel} must exist under the tower first`));
        const unit = must(
          createUnitRecord(
            this.d.ids.next(),
            { tenantId: t.value, propertyId },
            { code: c.code, unitTypeId: unitType.id, structureNodeId: location.id },
            {
              unitType,
              node: location,
              parent: null,
            },
          ),
        );
        const space = must(
          setServingTowers(
            {
              unitId: unit.id,
              tenantId: t.value,
              propertyId,
              locationNodeId: location.id,
              covered: defaults.covered,
              vehicle: defaults.vehicle,
              sizeLabel: null,
              ev: defaults.ev,
              accessible: defaults.accessible,
              tandem: defaults.tandem,
              servingTowerIds: [primaryTower.id],
              status: 'assignable',
              lockReason: null,
              version: 1,
            },
            input.towerNodeIds,
          ),
        );
        await this.insertUnit(tx, unit, actor, meta, t.value, propertyId);
        await tx.parking.insertSpace({ space, code: unit.code });
        created++;
      }
      await tx.audit.record({
        ...auditBy(actor, meta),
        action: 'property-registry.parking.generated',
        entityType: 'unit',
        entityId: null,
        tenantId: t.value,
        propertyId,
        after: { spaces: created },
      });
      return ok({ created });
    };
    if (mode === 'preview') return this.read(t.value, propertyId, actor, body);
    return abortable(() => this.write(t.value, propertyId, actor, meta, body, true));
  }

  async updateSpace(
    actor: Actor,
    propertyId: string,
    unitId: string,
    patch: SpaceUpdate,
    expectedVersion: number,
    meta: RequestMeta,
  ): R<ParkingSpaceRecord> {
    const t = await this.access(actor, propertyId, 'structure:update', meta, 'unit', unitId, 'parking');
    if (!t.ok) return t;
    const result = await abortable(() =>
      this.write(t.value, propertyId, actor, meta, async (tx) => {
        const rec = await tx.parking.getSpace(unitId, { forUpdate: true });
        if (!rec) return err(notFound());
        if (rec.space.version !== expectedVersion) return err(versionConflict());
        let space = rec.space;
        if (patch.lock !== undefined && patch.lock !== null) space = must(lockSpace(space, patch.lock.reason));
        if (patch.lock === null || patch.unlock) space = must(unlockSpace(space));
        if (patch.attributes) space = must(setSpaceAttributes(space, patch.attributes));
        if (patch.servingTowerIds) {
          for (const tower of patch.servingTowerIds)
            if (!(await tx.structure.node(tower)))
              return err(invalid('servingTowerIds', 'must be nodes of this property'));
          space = must(setServingTowers(space, patch.servingTowerIds));
        }
        if (!(await tx.parking.updateSpace(space, expectedVersion))) return err(versionConflict());
        if (patch.servingTowerIds) await tx.parking.setServingTowers(unitId, patch.servingTowerIds);
        await tx.audit.record({
          ...auditBy(actor, meta),
          action: 'property-registry.parking-space.updated',
          entityType: 'unit',
          entityId: unitId,
          tenantId: t.value,
          propertyId,
          before: spaceAudit(rec.space),
          after: spaceAudit(space),
        });
        return ok({ space, code: rec.code });
      }),
    );
    if (!result.ok && result.error.code === AppErrorCodes.NOT_FOUND)
      return this.notFoundFor(actor, 'structure:update', t.value, propertyId, 'unit', unitId, meta);
    return result;
  }

  async setEntitlements(
    actor: Actor,
    propertyId: string,
    rows: EntitlementRow[],
    meta: RequestMeta,
  ): R<EntitlementRow[]> {
    const t = await this.access(actor, propertyId, 'structure:update', meta, 'unit', null, 'parking');
    if (!t.ok) return t;
    return abortable(() =>
      this.write(t.value, propertyId, actor, meta, async (tx) => {
        const next = must(setEntitlements(rows));
        const before = await tx.parking.entitlements();
        await tx.parking.replaceEntitlements(next);
        await tx.audit.record({
          ...auditBy(actor, meta),
          action: 'property-registry.parking-entitlements.set',
          entityType: 'parking_entitlement',
          entityId: null,
          tenantId: t.value,
          propertyId,
          before: { entitlements: before },
          after: { entitlements: next },
        });
        return ok(next);
      }),
    );
  }

  async listAllotments(
    actor: Actor,
    propertyId: string,
    filter: { activeOnly: boolean; unitId?: string },
    page: PageRequest,
    meta: RequestMeta,
  ): R<Page<Allotment>> {
    const t = await this.access(actor, propertyId, 'structure:read', meta, 'unit', null, 'parking');
    if (!t.ok) return t;
    return ok(await this.read(t.value, propertyId, actor, (tx) => tx.allotments.list(filter, page)));
  }

  /** PRK-05: manual allotment, one space at a time. */
  async allot(
    actor: Actor,
    propertyId: string,
    input: { spaceUnitId: string; unitId: string; reason?: string | null },
    meta: RequestMeta,
  ): R<Allotment> {
    const t = await this.access(actor, propertyId, 'structure:update', meta, 'unit', input.spaceUnitId, 'parking');
    if (!t.ok) return t;
    return abortable(() =>
      this.write(t.value, propertyId, actor, meta, async (tx) => {
        await tx.units.lock([input.unitId]);
        const rec = await tx.parking.getSpace(input.spaceUnitId, { forUpdate: true });
        if (!rec) return err(notFound());
        const flat = await tx.units.get(input.unitId);
        if (!flat) return err(invalid('unitId', 'is not a unit of this property'));
        const flatType = must(await this.unitTypeOf(tx, flat.unitTypeId));
        const node = flat.structureNodeId ? await tx.structure.node(flat.structureNodeId) : null;
        const ancestry = node ? pathIds(node.path) : [];
        must(validateManualAllotment(rec.space, { kind: flatType.kind, ancestry }));
        const space = must(allotSpace(rec.space));
        if (!(await tx.parking.updateSpace(space, rec.space.version))) return err(versionConflict());
        const allotment = must(
          createAllotment(
            { tenantId: t.value, propertyId, newId: () => this.d.ids.next() },
            { spaceUnitId: input.spaceUnitId, unitId: input.unitId, source: 'manual', reason: input.reason ?? null },
            this.d.clock.now(),
          ),
        );
        await tx.allotments.insert(allotment);
        await this.recordAllotment(tx, actor, meta, t.value, propertyId, allotment, 'allotted');
        return ok(allotment);
      }),
    );
  }

  /** PRK-08: release, or transfer on resale to another flat (atomic: the space stays allotted). */
  async release(
    actor: Actor,
    propertyId: string,
    allotmentId: string,
    input: { reason: string; transferToUnitId?: string | null },
    meta: RequestMeta,
  ): R<Allotment> {
    const t = await this.access(actor, propertyId, 'structure:update', meta, 'unit', allotmentId, 'parking');
    if (!t.ok) return t;
    const result = await abortable(() =>
      this.write(t.value, propertyId, actor, meta, async (tx) => {
        // M2 lock order: allotment, then units, then spaces (all ascending); swap and confirm follow the same order.
        const current = await tx.allotments.get(allotmentId, { forUpdate: true });
        if (!current) return err(notFound());
        await tx.units.lock(input.transferToUnitId ? [current.unitId, input.transferToUnitId] : [current.unitId]);
        const now = this.d.clock.now();
        const closed = must(releaseAllotment(current, input.reason, now));
        if (!(await tx.allotments.update(closed, current.version))) return err(versionConflict());
        await this.recordAllotment(tx, actor, meta, t.value, propertyId, closed, 'released');
        await tx.parking.lockSpaces([current.spaceUnitId]);
        if (!input.transferToUnitId) {
          const rec = await tx.parking.getSpace(current.spaceUnitId);
          if (rec) {
            const space = must(freeSpace(rec.space));
            if (!(await tx.parking.updateSpace(space, rec.space.version))) return err(versionConflict());
          }
          return ok(closed);
        }
        const rec = await tx.parking.getSpace(current.spaceUnitId);
        if (!rec) return err(notFound());
        const flat = await tx.units.get(input.transferToUnitId);
        if (!flat) return err(invalid('transferToUnitId', 'is not a unit of this property'));
        const flatType = must(await this.unitTypeOf(tx, flat.unitTypeId));
        const node = flat.structureNodeId ? await tx.structure.node(flat.structureNodeId) : null;
        must(
          validateManualAllotment(
            { ...rec.space, status: 'assignable' },
            { kind: flatType.kind, ancestry: node ? pathIds(node.path) : [] },
          ),
        );
        const next = must(
          createAllotment(
            { tenantId: t.value, propertyId, newId: () => this.d.ids.next() },
            { spaceUnitId: current.spaceUnitId, unitId: flat.id, source: 'transfer', reason: input.reason },
            now,
          ),
        );
        await tx.allotments.insert(next);
        await this.recordAllotment(tx, actor, meta, t.value, propertyId, next, 'allotted');
        return ok(next);
      }),
    );
    if (!result.ok && result.error.code === AppErrorCodes.NOT_FOUND)
      return this.notFoundFor(actor, 'structure:update', t.value, propertyId, 'unit', allotmentId, meta);
    return result;
  }

  /** PRK-08: swap the flats of two active allotments; each new pair must still satisfy BR-PRK-03. */
  async swap(
    actor: Actor,
    propertyId: string,
    input: { firstAllotmentId: string; secondAllotmentId: string; reason: string },
    meta: RequestMeta,
  ): R<Allotment[]> {
    const t = await this.access(actor, propertyId, 'structure:update', meta, 'unit', input.firstAllotmentId, 'parking');
    if (!t.ok) return t;
    return abortable(() =>
      this.write(t.value, propertyId, actor, meta, async (tx) => {
        // M2: both allotments locked in ascending id order, then their flats, then their spaces.
        const locked = new Map<string, Allotment>();
        for (const id of [input.firstAllotmentId, input.secondAllotmentId].sort()) {
          const row = await tx.allotments.get(id, { forUpdate: true });
          if (row) locked.set(id, row);
        }
        const a = locked.get(input.firstAllotmentId);
        const b = locked.get(input.secondAllotmentId);
        if (!a || !b) return err(notFound());
        await tx.units.lock([a.unitId, b.unitId]);
        const now = this.d.clock.now();
        const swapped = must(
          swapAllotments({ tenantId: t.value, propertyId, newId: () => this.d.ids.next() }, a, b, input.reason, now),
        );
        const [closedA, closedB, newA, newB] = swapped;
        await tx.parking.lockSpaces([a.spaceUnitId, b.spaceUnitId]);
        for (const [space, flatId] of [
          [newA.spaceUnitId, newA.unitId],
          [newB.spaceUnitId, newB.unitId],
        ] as const) {
          const rec = await tx.parking.getSpace(space);
          const flat = await tx.units.get(flatId);
          if (!rec || !flat) return err(notFound());
          const node = flat.structureNodeId ? await tx.structure.node(flat.structureNodeId) : null;
          const ancestry = node ? pathIds(node.path) : [];
          if (!flatMatchesSpace(ancestry, rec.space))
            return err(domainError('SERVING_TAG_MISMATCH', "The space does not serve the flat's tower (BR-PRK-03)"));
        }
        if (!(await tx.allotments.update(closedA, a.version))) return err(versionConflict());
        if (!(await tx.allotments.update(closedB, b.version))) return err(versionConflict());
        await tx.allotments.insert(newA);
        await tx.allotments.insert(newB);
        for (const x of [closedA, closedB, newA, newB])
          await this.recordAllotment(tx, actor, meta, t.value, propertyId, x, x.releasedAt ? 'released' : 'allotted');
        return ok([newA, newB]);
      }),
    );
  }

  /** PRK-06 / BR-PRK-09: validate an imported allotment; valid rows load, the rest are reported. */
  async importAllotments(
    actor: Actor,
    propertyId: string,
    csvText: string,
    dryRun: boolean,
    meta: RequestMeta,
  ): R<ImportOutcome> {
    const t = await this.access(actor, propertyId, 'structure:update', meta, 'unit', null, 'parking');
    if (!t.ok) return t;
    const parsed = parseCsv(csvText);
    if (!parsed.ok) return parsed;
    const body = async (tx: RegistryTx): Promise<Result<ImportOutcome, DomainError>> => {
      await tx.units.lock(null);
      const spaces = await tx.parking.allSpaces();
      const units = await tx.units.list({}, { limit: 200 });
      const types = await tx.unitTypes.list();
      const nodes = await tx.structure.allNodes();
      const nodeById = new Map(nodes.map((n) => [n.id, n]));
      const typeById = new Map(types.map((x) => [x.id, x]));
      const flatLookup = new Map<string, { unitId: string; kind: UnitKind; ancestry: string[] }>();
      let cursor: string | null = null;
      let page = units;
      for (;;) {
        for (const u of page.items) {
          const type = typeById.get(u.unitTypeId);
          const node = u.structureNodeId ? nodeById.get(u.structureNodeId) : undefined;
          flatLookup.set(u.code.toLowerCase(), {
            unitId: u.id,
            kind: type?.kind ?? 'other',
            ancestry: node ? pathIds(node.path) : [],
          });
        }
        cursor = page.nextCursor;
        if (!cursor) break;
        page = await tx.units.list({}, { limit: 200, cursor });
      }
      const plan = planAllotmentImport(parsed.value, {
        spaceByCode: new Map(
          spaces.map((r) => [
            r.code.toLowerCase(),
            { unitId: r.space.unitId, status: r.space.status, servingTowerIds: r.space.servingTowerIds },
          ]),
        ),
        flatByCode: flatLookup,
      });
      const base = { dryRun, total: parsed.value.rows.length, valid: plan.valid.length, errors: plan.errors };
      if (dryRun || plan.valid.length === 0) return ok({ ...base, created: 0 });
      const now = this.d.clock.now();
      let created = 0;
      for (const row of plan.valid) {
        const rec = await tx.parking.getSpace(row.spaceUnitId, { forUpdate: true });
        if (!rec || rec.space.status !== 'assignable') continue;
        const space = must(allotSpace(rec.space));
        if (!(await tx.parking.updateSpace(space, rec.space.version))) continue;
        const a = must(
          createAllotment(
            { tenantId: t.value, propertyId, newId: () => this.d.ids.next() },
            { spaceUnitId: row.spaceUnitId, unitId: row.unitId, source: 'import', reason: null },
            now,
          ),
        );
        await tx.allotments.insert(a);
        await this.recordAllotment(tx, actor, meta, t.value, propertyId, a, 'allotted');
        created++;
      }
      await tx.audit.record({
        ...auditBy(actor, meta),
        action: 'property-registry.parking-allotment.imported',
        entityType: 'parking_allotment',
        entityId: null,
        tenantId: t.value,
        propertyId,
        after: { total: base.total, created, rejected: plan.errors.length },
      });
      return ok({ ...base, created });
    };
    return dryRun
      ? this.read(t.value, propertyId, actor, body)
      : abortable(() => this.write(t.value, propertyId, actor, meta, body));
  }

  /** PRK-07: preview a system draw. Stores the snapshot, seed and rules; nothing is allotted yet. */
  async previewDraw(
    actor: Actor,
    propertyId: string,
    input: { towerIds: string[]; seed?: number | null; excludedUnitIds?: string[] },
    meta: RequestMeta,
  ): R<DrawRunRecord> {
    const t = await this.access(actor, propertyId, 'structure:update', meta, 'unit', null, 'parking');
    if (!t.ok) return t;
    if (input.towerIds.length === 0) return err(invalid('towerIds', 'choose at least one tower'));
    const seed = input.seed ?? this.d.seeds.next();
    if (!Number.isInteger(seed) || seed < 0 || seed > 4294967295)
      return err(invalid('seed', 'must be a 32-bit unsigned integer'));
    return abortable(() =>
      this.write(t.value, propertyId, actor, meta, async (tx) => {
        for (const id of input.towerIds) {
          const tower = await tx.structure.node(id);
          if (!tower) return err(invalid('towerIds', 'must be nodes of this property'));
        }
        const snapshot = await this.buildSnapshot(tx, input.towerIds);
        const rules: DrawRules = {
          towerIds: [...new Set(input.towerIds)].sort(),
          excludedUnitIds: [...(input.excludedUnitIds ?? [])],
        };
        const result = runDraw(snapshot, rules, seed);
        const run: DrawRunRecord = {
          id: this.d.ids.next(),
          tenantId: t.value,
          propertyId,
          status: 'previewed',
          algorithm: DRAW_ALGORITHM_VERSION,
          seed,
          rules,
          snapshot,
          result,
          excludedUnitIds: rules.excludedUnitIds,
          createdAt: this.d.clock.now().toISOString(),
          confirmedAt: null,
        };
        await tx.runs.insert(run);
        await tx.audit.record({
          ...auditBy(actor, meta),
          action: 'property-registry.parking-draw.previewed',
          entityType: 'parking_allotment_run',
          entityId: run.id,
          tenantId: t.value,
          propertyId,
          after: { seed, towers: rules.towerIds, canConfirm: result.canConfirm },
        });
        return ok(run);
      }),
    );
  }

  async getDraw(actor: Actor, propertyId: string, runId: string, meta: RequestMeta): R<DrawRunRecord> {
    const t = await this.access(actor, propertyId, 'structure:read', meta, 'parking_allotment_run', runId, 'parking');
    if (!t.ok) return t;
    const run = await this.read(t.value, propertyId, actor, (tx) => tx.runs.get(runId));
    return run
      ? ok(run)
      : this.notFoundFor(actor, 'structure:read', t.value, propertyId, 'parking_allotment_run', runId, meta);
  }

  /** PRK-07 confirm: re-checks the snapshot under locks (B2), blocks shortfalls (BR-PRK-05), then makes the draw immutable. */
  async confirmDraw(
    actor: Actor,
    propertyId: string,
    runId: string,
    input: { excludedUnitIds?: string[] },
    meta: RequestMeta,
  ): R<DrawRunRecord> {
    const t = await this.access(actor, propertyId, 'structure:update', meta, 'parking_allotment_run', runId, 'parking');
    if (!t.ok) return t;
    const result = await abortable(() =>
      this.write(t.value, propertyId, actor, meta, async (tx) => {
        // Lock order: the run, then every unit, then every space (ascending within each). Concurrent confirms
        // of one run serialise on the run row; allotment writers take units before spaces.
        const run = await tx.runs.get(runId, { forUpdate: true });
        if (!run) return err(notFound());
        if (run.status !== 'previewed')
          return err(appError(AppErrorCodes.INVALID_STATE, 'Only a previewed draw can be confirmed'));
        await tx.units.lock(null);
        await tx.parking.lockSpaces(null);
        const current = await this.buildSnapshot(tx, run.rules.towerIds);
        if (drawInputs(current) !== drawInputs(run.snapshot as StoredSnapshot)) return err(staleDraw());
        const excluded = [...new Set([...run.excludedUnitIds, ...(input.excludedUnitIds ?? [])])];
        const rules: DrawRules = { towerIds: run.rules.towerIds, excludedUnitIds: excluded };
        const draw = runDraw(run.snapshot as StoredSnapshot, rules, run.seed);
        if (!draw.canConfirm) {
          return err(
            domainError(
              'DRAW_SHORTFALL',
              'A tower is short of spaces; add spaces, change entitlements or exclude flats',
              [
                ...draw.towers
                  .filter((x) => x.shortfall > 0)
                  .map((x) => ({ towerId: x.towerId, shortfall: x.shortfall })),
                ...draw.unmatchedFlats.map((u) => ({ unitId: u.unitId, shortfall: u.shortfall })),
              ],
            ),
          );
        }
        const now = this.d.clock.now();
        const records: { space: ParkingSpace; code: string; version: number }[] = [];
        for (const a of draw.allotments) {
          const rec = await tx.parking.getSpace(a.spaceUnitId, { forUpdate: true });
          const live = rec ? await tx.allotments.activeForSpace(a.spaceUnitId) : null;
          if (!rec || rec.space.status !== 'assignable' || live) return err(staleDraw());
          records.push({ space: rec.space, code: rec.code, version: rec.space.version });
        }
        for (const rec of records) {
          const allotted = must(allotSpace(rec.space));
          if (!(await tx.parking.updateSpace(allotted, rec.version))) return err(versionConflict());
        }
        for (const a of draw.allotments) {
          const allotment = must(
            createAllotment(
              { tenantId: t.value, propertyId, newId: () => this.d.ids.next() },
              { spaceUnitId: a.spaceUnitId, unitId: a.unitId, source: 'draw', reason: null, drawRunId: runId },
              now,
            ),
          );
          await tx.allotments.insert(allotment);
        }
        // m1: the final rules (with the exclusions added here) are stored with the result, so the stored
        // snapshot, rules and seed reproduce the stored result.
        const confirmed: DrawRunRecord = {
          ...run,
          status: 'confirmed',
          rules,
          result: draw,
          excludedUnitIds: excluded,
          confirmedAt: now.toISOString(),
        };
        await tx.runs.confirm(confirmed);
        await tx.audit.record({
          ...auditBy(actor, meta),
          action: 'property-registry.parking-draw.confirmed',
          entityType: 'parking_allotment_run',
          entityId: runId,
          tenantId: t.value,
          propertyId,
          after: { allotments: draw.allotments.length, excluded: excluded.length, seed: run.seed },
        });
        await tx.outbox.append({
          type: PropertyRegistryEvents.ParkingDrawConfirmed,
          tenantId: t.value,
          propertyId,
          aggregateId: runId,
          payload: { allotments: draw.allotments.length, algorithm: run.algorithm },
        });
        return ok(confirmed);
      }),
    );
    if (!result.ok && result.error.code === AppErrorCodes.NOT_FOUND)
      return this.notFoundFor(actor, 'structure:update', t.value, propertyId, 'parking_allotment_run', runId, meta);
    return result;
  }

  // ---------------- internals ----------------

  /** Authorise an action on a property: BR-ACC-01 (guard), then the property must exist in the tenant. */
  private async access(
    actor: Actor,
    propertyId: string,
    permission: Permission,
    meta: RequestMeta,
    entityType: string,
    entityId: string | null = null,
    module: 'structure' | 'parking' = 'structure',
  ): R<string> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const target = { tenantId: tid.value, propertyId, entityType, entityId };
    const g = await guard(this.d.denials, actor, permission, target, meta);
    if (!g.ok) return g;
    // Qualified grants (CONSUMER `R own`) need the residency slice; registry data is staff-only in I2.
    if (!g.value.unrestricted)
      return err(domainError(AppErrorCodes.FORBIDDEN, 'You do not have permission for this action', [{ permission }]));
    if (!(await this.d.properties.exists(tid.value, propertyId)))
      return notFoundLogged(this.d.denials, actor, permission, target, meta);
    if (!(await this.d.modules.isEnabled(tid.value, propertyId, module)))
      return err(
        domainError(AppErrorCodes.MODULE_DISABLED, `The ${module} module is not enabled for this property`, [
          { module },
        ]),
      );
    return ok(tid.value);
  }

  private async notFoundFor(
    actor: Actor,
    permission: Permission,
    tenantId: string,
    propertyId: string,
    entityType: string,
    entityId: string,
    meta: RequestMeta,
  ): R<never> {
    return notFoundLogged(this.d.denials, actor, permission, { tenantId, propertyId, entityType, entityId }, meta);
  }

  private read<T>(tenantId: string, propertyId: string, actor: Actor, fn: (tx: RegistryTx) => Promise<T>): Promise<T> {
    return this.d.uow.run({ tenantId, propertyId, userId: actor.userId }, fn);
  }

  /** Writes: a property-scoped transaction, except where a tenant-wide count is needed (plan limits). */
  private write<T>(
    tenantId: string,
    propertyId: string,
    actor: Actor,
    _meta: RequestMeta,
    fn: (tx: RegistryTx) => Promise<Result<T, DomainError>>,
    tenantWide = false,
  ) {
    return this.d.uow.run({ tenantId, propertyId, userId: actor.userId, tenantWide }, fn);
  }

  /** PRP-03: unit type names are unique per property, case-insensitively (the database index would otherwise answer 500). */
  private async unitTypeNameTaken(tx: RegistryTx, name: string, exceptId: string | null): Promise<boolean> {
    const lower = name.trim().toLowerCase();
    return (await tx.unitTypes.list()).some((x) => x.id !== exceptId && x.name.toLowerCase() === lower);
  }

  private async unitTypeOf(tx: RegistryTx, id: string): Promise<Result<UnitType, DomainError>> {
    const t = await tx.unitTypes.get(id);
    return t ? ok(t) : err(invalid('unitTypeId', 'is not a unit type of this property'));
  }

  private async insertUnit(
    tx: RegistryTx,
    unit: Unit,
    actor: Actor,
    meta: RequestMeta,
    tenantId: string,
    propertyId: string,
  ) {
    await tx.units.insert(unit);
    await tx.audit.record({
      ...auditBy(actor, meta),
      action: 'property-registry.unit.created',
      entityType: 'unit',
      entityId: unit.id,
      tenantId,
      propertyId,
      after: unitAudit(unit),
    });
    await tx.outbox.append({
      type: PropertyRegistryEvents.UnitCreated,
      tenantId,
      propertyId,
      aggregateId: unit.id,
      payload: { unitTypeId: unit.unitTypeId, status: unit.status },
    });
  }

  private async recordAllotment(
    tx: RegistryTx,
    actor: Actor,
    meta: RequestMeta,
    tenantId: string,
    propertyId: string,
    a: Allotment,
    action: 'allotted' | 'released',
  ) {
    await tx.audit.record({
      ...auditBy(actor, meta),
      action: `property-registry.parking-allotment.${action}`,
      entityType: 'parking_allotment',
      entityId: a.id,
      tenantId,
      propertyId,
      after: {
        spaceUnitId: a.spaceUnitId,
        unitId: a.unitId,
        source: a.source,
        reason: a.reason,
        releaseReason: a.releaseReason,
      },
    });
    await tx.outbox.append({
      type: PropertyRegistryEvents.ParkingAllotmentChanged,
      tenantId,
      propertyId,
      aggregateId: a.id,
      payload: { action, spaceUnitId: a.spaceUnitId, unitId: a.unitId },
    });
  }

  /** The draw snapshot: flats with their tower and entitlement, and every parking space. */
  private async buildSnapshot(tx: RegistryTx, towerIds: readonly string[]): Promise<DrawSnapshot> {
    const towers = [...new Set(towerIds)];
    const nodes = await tx.structure.allNodes();
    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    const types = await tx.unitTypes.list();
    const typeById = new Map(types.map((x) => [x.id, x]));
    const entitlements = await tx.parking.entitlements();
    const held = new Map<string, number>();
    for (const a of await tx.allotments.activeAll()) held.set(a.unitId, (held.get(a.unitId) ?? 0) + 1);
    const typeRows = entitlements.filter((e) => e.scope === 'unit_type');
    const unitRows = entitlements.filter((e) => e.scope === 'unit');
    const flats: DrawFlat[] = [];
    let cursor: string | null = null;
    for (;;) {
      const page: Page<Unit> = await tx.units.list(
        { excludeParking: true },
        { limit: 200, ...(cursor ? { cursor } : {}) },
      );
      for (const u of page.items) {
        const type = typeById.get(u.unitTypeId);
        if (!type || type.kind !== 'flat' || !u.structureNodeId) continue;
        const node = nodeById.get(u.structureNodeId);
        if (!node) continue;
        const onPath = pathIds(node.path).filter((id) => towers.includes(id));
        const tower = onPath[onPath.length - 1];
        if (!tower) continue;
        const e = resolveEntitlement(u, typeRows, unitRows);
        // BR-PRK-05: spaces the flat already holds (manual, imported or from an earlier draw) count toward it.
        const remaining = e.spaces - (held.get(u.id) ?? 0);
        if (remaining <= 0) continue;
        flats.push({
          unitId: u.id,
          code: u.code,
          towerId: tower,
          required: remaining,
          requiresAccessible: e.requiresAccessible,
          requiresEv: e.requiresEv,
        });
      }
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    const spaces: DrawSpace[] = (await tx.parking.allSpaces()).map((r) => ({
      unitId: r.space.unitId,
      code: r.code,
      status: r.space.status,
      accessible: r.space.accessible,
      ev: r.space.ev,
      tandem: r.space.tandem,
      tandemPairKey: r.space.tandemPairKey ?? null,
      locationNodeId: r.space.locationNodeId,
      servingTowerIds: [...r.space.servingTowerIds],
    }));
    return { towerIds: towers.sort(), flats: flats.sort((a, b) => (a.unitId < b.unitId ? -1 : 1)), spaces };
  }

  /** Plan of a structure generation: which floors exist or are new, the codes, and the collisions. */
  private async planGeneration(
    tx: RegistryTx,
    input: GenerateStructureInput,
    propertyId: string,
  ): Promise<Result<GenerationPlan, DomainError>> {
    const tower = await tx.structure.node(input.towerNodeId);
    if (!tower || tower.propertyId !== propertyId)
      return err(invalid('towerNodeId', 'must be a node of this property'));
    const floors = expandFloorRange(input.floors);
    if (!floors.ok) return floors;
    const skip = new Set(
      (input.skipFloors ?? [])
        .map((l) => parseFloorLabel(l))
        .filter((r) => r.ok)
        .map((r) => (r.ok ? r.value : 0)),
    );
    const children = await tx.structure.nodes({ parentId: tower.id }, { limit: 1000 });
    const existingLabels = new Set(children.items.map((c) => c.displayLabel).filter((x): x is string => !!x));
    const toCreate: string[] = [];
    const existing: string[] = [];
    const skippedBasement: string[] = [];
    const unitFloors: number[] = [];
    for (const f of floors.value) {
      if (skip.has(f)) continue;
      const label = floorLabel(f);
      if (existingLabels.has(label)) existing.push(label);
      else toCreate.push(label);
      if (input.units && f < 0) skippedBasement.push(label);
      else if (input.units) unitFloors.push(f);
    }
    if (!input.units) {
      return ok({
        floorsToCreate: toCreate,
        floorsExisting: existing,
        skippedBasementFloors: [],
        codes: [],
        collisions: [],
      });
    }
    const numbering = previewNumbering({
      pattern: input.units.pattern,
      tower: tower.name,
      floors: unitFloors,
      positionsPerFloor: input.units.positionsPerFloor,
      skipFloors: [],
      skipPositions: input.units.skipPositions ?? [],
      existingCodes: await tx.units.codes(),
    });
    if (!numbering.ok) return numbering;
    return ok({
      floorsToCreate: toCreate,
      floorsExisting: existing,
      skippedBasementFloors: skippedBasement,
      codes: numbering.value.codes.map((c) => ({ code: c.code, floorLabel: c.floorLabel, position: c.position })),
      collisions: numbering.value.collisions.map((c) => ({ code: c.code, reason: c.reason })),
    });
  }
}

const nodeAudit = (n: StructureNode) => ({
  name: n.name,
  level: n.level,
  kind: n.kind,
  sortIndex: n.sortIndex,
  displayLabel: n.displayLabel,
  areaX100: n.areaX100?.toString() ?? null,
  version: n.version,
});

const unitAudit = (u: Unit) => ({
  code: u.code,
  unitTypeId: u.unitTypeId,
  structureNodeId: u.structureNodeId,
  area: u.areaX100 === null ? null : formatArea(u.areaX100),
  areaUom: u.areaUom,
  bedrooms: u.bedrooms,
  status: u.status,
  parentUnitId: u.parentUnitId,
  version: u.version,
});

const spaceAudit = (s: ParkingSpace) => ({
  status: s.status,
  lockReason: s.lockReason,
  servingTowerIds: s.servingTowerIds,
  ev: s.ev,
  accessible: s.accessible,
  tandem: s.tandem,
  version: s.version,
});
