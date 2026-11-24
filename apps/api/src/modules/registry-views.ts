import {
  formatArea,
  type Allotment,
  type DrawRunRecord,
  type NodeView,
  type OccupantRef,
  type UnitInvoiceRef,
  type ParkingSpaceRecord,
  type StructureLevel,
  type Unit,
  type UnitType,
} from '@propsquare/application-property-registry';
import { unitOccupantView } from './residency-views';

/** API views of the property registry: decimal areas, camelCase, no domain objects leave the module. */

export const unitView = (u: Unit) => ({
  id: u.id,
  code: u.code,
  unitTypeId: u.unitTypeId,
  structureNodeId: u.structureNodeId,
  area: u.areaX100 === null ? null : formatArea(u.areaX100),
  areaUom: u.areaUom,
  bedrooms: u.bedrooms,
  status: u.status,
  customAttributes: { ...u.customAttributes },
  parentUnitId: u.parentUnitId,
  version: u.version,
});

/** PRP-07: occupants (residency) and the dues, payment, booking and communication logs (I4-I7). */
/** PRP-07: one invoice of the unit in the unit detail (the number is display data only, ADR-0008). */
export const unitInvoiceView = (i: UnitInvoiceRef) => ({
  id: i.id,
  unitId: i.unitId,
  number: i.number,
  status: i.status,
  issueDate: i.issueDate,
  dueDate: i.dueDate,
  totalMinor: i.totalMinor,
  amountPaidMinor: i.amountPaidMinor,
  isOverdue: i.isOverdue,
});

export const unitDetailView = (
  u: Unit,
  occupants: readonly OccupantRef[] = [],
  occupantsVisible = true,
  invoices: readonly UnitInvoiceRef[] = [],
  invoicesVisible = false,
  invoicesHasMore = false,
) => ({
  ...unitView(u),
  occupantsVisible,
  occupants: occupants.map(unitOccupantView),
  invoicesVisible,
  invoicesHasMore,
  invoices: invoices.map(unitInvoiceView),
  payments: [] as Record<string, unknown>[],
  bookings: [] as Record<string, unknown>[],
  communications: [] as Record<string, unknown>[],
});

export const unitTypeView = (t: UnitType) => ({
  id: t.id,
  name: t.name,
  kind: t.kind,
  defaultFeePlanId: t.defaultFeePlanId,
  version: t.version,
});

export const levelsView = (levels: readonly StructureLevel[]) => ({
  levels: levels.map((l) => ({ level: l.level, name: l.name })),
});

export const nodeView = (v: NodeView) => ({
  id: v.node.id,
  parentId: v.node.parentId,
  level: v.node.level,
  name: v.node.name,
  kind: v.node.kind,
  sortIndex: v.node.sortIndex,
  displayLabel: v.node.displayLabel,
  path: v.node.path,
  area: v.node.areaX100 === null ? null : formatArea(v.node.areaX100),
  rolledUpArea: formatArea(v.rolledUpAreaX100),
  version: v.node.version,
});

export const spaceView = (r: ParkingSpaceRecord) => ({
  unitId: r.space.unitId,
  code: r.code,
  locationNodeId: r.space.locationNodeId,
  covered: r.space.covered,
  vehicle: r.space.vehicle,
  sizeLabel: r.space.sizeLabel,
  ev: r.space.ev,
  accessible: r.space.accessible,
  tandem: r.space.tandem,
  servingTowerIds: [...r.space.servingTowerIds],
  status: r.space.status,
  lockReason: r.space.lockReason,
  tandemPairKey: r.space.tandemPairKey ?? null,
  version: r.space.version,
});

export const allotmentView = (a: Allotment) => ({
  id: a.id,
  spaceUnitId: a.spaceUnitId,
  unitId: a.unitId,
  drawRunId: a.drawRunId,
  source: a.source,
  reason: a.reason,
  allottedAt: a.allottedAt.toISOString(),
  releasedAt: a.releasedAt ? a.releasedAt.toISOString() : null,
  releaseReason: a.releaseReason,
  version: a.version,
});

export const drawView = (r: DrawRunRecord) => ({
  id: r.id,
  status: r.status,
  algorithm: r.algorithm,
  seed: r.seed,
  rules: { towerIds: [...r.rules.towerIds], excludedUnitIds: [...r.rules.excludedUnitIds] },
  result: r.result as Record<string, unknown>,
  excludedUnitIds: [...r.excludedUnitIds],
  createdAt: r.createdAt,
  confirmedAt: r.confirmedAt,
});
