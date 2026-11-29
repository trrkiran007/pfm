// The receivables deps the worker's scheduler and reconciliation use (I4 slice 6). The published queries of tenancy,
// property-registry and residency are bound here to their adapters (CLAUDE.md section 4: the composition root is the only place
// that binds ports). The worker never reads a bank detail, so the vault refuses; a run never needs one (ADR-0015).
import { createPropertyRegistryQueries } from '@propsquare/application-property-registry';
import { areaHundredths, type ReceivablesDeps } from '@propsquare/application-receivables';
import { createResidencyQueries } from '@propsquare/application-residency';
import { createTenancyQueries } from '@propsquare/application-tenancy';
import { PgAccessDenialLog } from '@propsquare/infrastructure-audit';
import { PgPropertyRegistryUnitOfWork } from '@propsquare/infrastructure-property-registry';
import { PgReceivablesUnitOfWork, ReceivablesGatewayVault } from '@propsquare/infrastructure-receivables';
import { PgResidencyUnitOfWork } from '@propsquare/infrastructure-residency';
import { PgTenancyUnitOfWork } from '@propsquare/infrastructure-tenancy';
import type { Pool } from '@propsquare/platform';
import type { Clock, IdGenerator, LocalDate } from '@propsquare/shared-kernel';
import { createHash } from 'node:crypto';

export interface ReceivablesWorkerDeps {
  readonly pool: Pool;
  readonly kek: Buffer;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  /**
   * I5 slice 4 fix (OQ-141, OQ-143): the receivables key-encryption key. Given, the worker opens gateway secrets (the sweep asks
   * the gateway, the backstop posts captures); omitted, the vault refuses as before.
   */
  readonly receivablesKek?: Buffer;
}

export function receivablesWorkerDeps(d: ReceivablesWorkerDeps): ReceivablesDeps {
  const auditDeps = { kek: d.kek, ids: d.ids, clock: d.clock };
  const tenancyQueries = createTenancyQueries(new PgTenancyUnitOfWork({ pool: d.pool, ...auditDeps }));
  const registryQueries = createPropertyRegistryQueries(
    new PgPropertyRegistryUnitOfWork({ pool: d.pool, ...auditDeps }),
  );
  // D2 (BR-MNY-06): residency's "today" is the property-local date; the zones come from tenancy's published query.
  const residencyQueries = createResidencyQueries(new PgResidencyUnitOfWork({ pool: d.pool, ...auditDeps }), d.clock, {
    timezones: async (t, ids) =>
      ids.length === 0
        ? new Map()
        : new Map((await tenancyQueries.getProperties(t, ids)).map((b) => [b.id, b.timezone] as const)),
  });
  return {
    digest: (text) => createHash('sha256').update(text).digest('hex'),
    uow: new PgReceivablesUnitOfWork({ pool: d.pool, ...auditDeps }),
    denials: new PgAccessDenialLog(d.pool, auditDeps),
    ids: d.ids,
    clock: d.clock,
    properties: {
      find: async (t, p) => {
        const brief = (await tenancyQueries.getProperties(t, [p]))[0];
        return brief ? { timezone: brief.timezone, archived: brief.status === 'archived', name: brief.name } : null;
      },
    },
    modules: { isEnabled: (t, p, m) => tenancyQueries.isModuleEnabled(t, p, m) },
    bank: {
      seal: async () => refused('bank details'),
      open: async () => refused('bank details'),
    },
    // I5 slice 1 (PAY-08): the worker never seals a gateway secret. Slice 4 fix: the sweep opens them inside the gateway call.
    gatewaySecrets: d.receivablesKek
      ? new ReceivablesGatewayVault(d.receivablesKek)
      : {
          seal: async () => refused('gateway secrets'),
          open: async () => refused('gateway secrets'),
        },
    flags: { isEnabled: async (t, key) => (await tenancyQueries.getFlags(t))[key] === true },
    // The scheduler's numbers are not looked up by the worker (the number filter is an API read): the limiter refuses.
    numberLookups: { hit: async () => refused('number lookups') },
    parties: {
      allUnits: async (t, p) =>
        (await registryQueries.getUnitFacts(t, p, null)).map((u) => ({
          id: u.id,
          code: u.code,
          status: u.status,
          isParkingSpace: u.isParkingSpace,
          unitTypeId: u.unitTypeId,
          areaX100: areaHundredths(u.area),
          areaUom: u.areaUom,
          ancestry: u.ancestry,
        })),
      units: async (t, p, unitIds) =>
        (await registryQueries.getUnitFacts(t, p, [...unitIds])).map((u) => ({
          id: u.id,
          code: u.code,
          status: u.status,
          isParkingSpace: u.isParkingSpace,
          unitTypeId: u.unitTypeId,
          areaX100: areaHundredths(u.area),
          areaUom: u.areaUom,
          ancestry: u.ancestry,
        })),
      existingUnitIds: (t, p, unitIds) => registryQueries.unitsExist(t, p, [...unitIds]),
      structureNodeIds: async (t, p, nodeIds) =>
        Object.keys(await registryQueries.getStructureAncestry(t, p, [...nodeIds])),
      unitTypeIds: async (t, p, typeIds) => (await registryQueries.getUnitTypes(t, p, [...typeIds])).map((u) => u.id),
      templateChargeHeads: async (t, p) =>
        ((await tenancyQueries.getBillingProfile(t, p))?.defaultChargeHeads ?? []).map((h) => ({
          name: h.name,
          taxRateBp: h.taxRateBp,
          taxCode: h.taxCode,
        })),
      primaryOccupants: (t, p, unitIds, asOf) => residencyQueries.getPrimaryOccupants(t, p, [...unitIds], asOf),
      // I4 slice 9 (BIL-14): the occupancies that start inside a window, for the move-ins of a pro-rated run (one published query).
      occupanciesOverlapping: async (t, p, from, to) =>
        (await residencyQueries.getOccupanciesOverlapping(t, p, from, to)).map((o) => ({
          unitId: o.unitId,
          memberId: o.memberId,
          isPrimary: o.isPrimary,
          startDate: o.startDate as LocalDate,
          endDate: o.endDate as LocalDate | null,
        })),
      parkingAllotments: async (t, p, unitIds, asOf) =>
        (await registryQueries.getParkingAllotments(t, p, asOf, [...unitIds])).map((a) => ({
          flatUnitId: a.unitId,
          spaceUnitId: a.spaceUnitId,
          // R5: the space's display label (its code) names its parking line.
          spaceCode: a.spaceCode,
        })),
      billableMembers: async (t, p) =>
        (await residencyQueries.getBillableMembers(t, p)).map((m) => ({ id: m.id, name: m.name, status: m.status })),
      members: async (t, p, memberIds) =>
        (await residencyQueries.getMembers(t, p, [...memberIds])).map((m) => ({
          id: m.id,
          name: m.name,
          status: m.status,
        })),
    },
  };
}

function refused(what: string): never {
  throw new Error(`the worker does not use ${what}`);
}
