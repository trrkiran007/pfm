import { formatArea, pathIds } from '@propsquare/domain-property-registry';
import type { RegistryUnitOfWork } from './ports';
import type { ParkingAllotmentFact, PropertyRegistryQueries, UnitFact } from './public';

/** Implementation of the published queries: each call runs in its own property-scoped transaction. */
export function createPropertyRegistryQueries(uow: RegistryUnitOfWork): PropertyRegistryQueries {
  return {
    async getUnitTypes(tenantId, propertyId, typeIds) {
      if (typeIds.length === 0) return [];
      return uow.run({ tenantId, propertyId }, async (tx) => {
        const wanted = new Set(typeIds);
        return (await tx.unitTypes.list())
          .filter((t) => wanted.has(t.id))
          .map((t) => ({ id: t.id, name: t.name }));
      });
    },

    async getUnitFacts(tenantId, propertyId, unitIds) {
      return uow.run({ tenantId, propertyId }, async (tx) => {
        const units =
          unitIds === null
            ? await collectAll((cursor) => tx.units.list({}, { limit: 200, ...(cursor ? { cursor } : {}) }))
            : await tx.units.getMany(unitIds);
        const types = new Map((await tx.unitTypes.list()).map((t) => [t.id, t.name]));
        const nodes = new Map((await tx.structure.allNodes()).map((n) => [n.id, n]));
        const parkingSpaces = new Set(await tx.parking.spaceUnitIds());
        const facts: UnitFact[] = units.map((u) => {
          const node = u.structureNodeId ? nodes.get(u.structureNodeId) : undefined;
          return {
            id: u.id,
            code: u.code,
            unitTypeId: u.unitTypeId,
            unitTypeName: types.get(u.unitTypeId) ?? '',
            area: u.areaX100 === null ? null : formatArea(u.areaX100),
            areaUom: u.areaUom,
            status: u.status,
            structureNodeId: u.structureNodeId,
            ancestry: node ? pathIds(node.path) : [],
            parentUnitId: u.parentUnitId,
            isParkingSpace: parkingSpaces.has(u.id),
          };
        });
        return facts;
      });
    },

    async getStructureAncestry(tenantId, propertyId, nodeIds) {
      return uow.run({ tenantId, propertyId }, async (tx) => {
        const nodes = new Map((await tx.structure.allNodes()).map((n) => [n.id, n]));
        const out: Record<string, string[]> = {};
        for (const id of nodeIds) {
          const node = nodes.get(id);
          if (node) out[id] = pathIds(node.path);
        }
        return out;
      });
    },

    async getParkingAllotments(tenantId, propertyId, asOf, flatUnitIds) {
      return uow.run({ tenantId, propertyId }, async (tx) => {
        const allotments = await tx.allotments.atTime(asOf, flatUnitIds);
        const spaces = new Map((await tx.parking.allSpaces()).map((r) => [r.space.unitId, r]));
        const out: ParkingAllotmentFact[] = [];
        for (const a of allotments) {
          const rec = spaces.get(a.spaceUnitId);
          if (!rec) continue;
          out.push({
            allotmentId: a.id,
            spaceUnitId: a.spaceUnitId,
            spaceCode: rec.code,
            unitId: a.unitId,
            allottedAt: a.allottedAt.toISOString(),
            covered: rec.space.covered,
            vehicle: rec.space.vehicle,
            ev: rec.space.ev,
            accessible: rec.space.accessible,
            tandem: rec.space.tandem,
          });
        }
        return out;
      });
    },

    async countUnits(tenantId) {
      return uow.run({ tenantId, propertyId: null, tenantWide: true }, (tx) => tx.units.countForTenant());
    },

    async unitsExist(tenantId, propertyId, unitIds) {
      if (unitIds.length === 0) return [];
      return uow.run({ tenantId, propertyId }, (tx) => tx.units.existingIds(unitIds));
    },

    async unitIdsByCodes(tenantId, propertyId, codes) {
      const wanted = [...new Set(codes.map((c) => c.trim().toLowerCase()).filter((c) => c !== ''))];
      if (wanted.length === 0) return {};
      return uow.run({ tenantId, propertyId }, async (tx) => {
        const out: Record<string, string> = {};
        for (const r of await tx.units.idsByCodes(wanted)) out[r.code.toLowerCase()] = r.id;
        return out;
      });
    },
  };
}

async function collectAll<T extends { id: string }>(
  page: (cursor: string | undefined) => Promise<{ items: readonly T[]; nextCursor: string | null }>,
): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | undefined;
  for (;;) {
    const p = await page(cursor);
    out.push(...p.items);
    if (!p.nextCursor) return out;
    cursor = p.nextCursor;
  }
}
