import { defineStateMachine, domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { invalid, Issues } from './issues';
import type { UnitKind } from './units';

/** PRK-03: status of a parking space. */
export const SpaceStatuses = ['assignable', 'locked', 'allotted'] as const;
export type SpaceStatus = (typeof SpaceStatuses)[number];

/** PRK-03: a locked space carries one of these reasons. */
export const LockReasons = ['reserved', 'sold_separately', 'visitor', 'management_held'] as const;
export type LockReason = (typeof LockReasons)[number];

export const VehicleTypes = ['car', 'two_wheeler'] as const;
export type VehicleType = (typeof VehicleTypes)[number];

/** PRK-03 status machine: only these moves are legal (CLAUDE.md §12 style). */
export const SpaceStateMachine = defineStateMachine<SpaceStatus>('parking-space', {
  assignable: ['locked', 'allotted'],
  locked: ['assignable'],
  allotted: ['assignable'],
});

export const SPACE_ALREADY_ALLOTTED = 'SPACE_ALREADY_ALLOTTED';
export const SERVING_TAG_MISMATCH = 'SERVING_TAG_MISMATCH';
export const SPACE_NOT_ASSIGNABLE = 'SPACE_NOT_ASSIGNABLE';

/** PRK-01: a parking space is a unit of type parking plus these attributes. */
export interface ParkingSpace {
  readonly unitId: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly locationNodeId: string;
  readonly covered: boolean;
  readonly vehicle: VehicleType;
  readonly sizeLabel: string | null;
  readonly ev: boolean;
  readonly accessible: boolean;
  readonly tandem: boolean;
  /** M1: spaces that share this key form one tandem pair (at most two per property); null when unpaired. */
  readonly tandemPairKey?: string | null;
  /** PRK-02: structure nodes (towers) this space serves; a podium space may list several. */
  readonly servingTowerIds: readonly string[];
  readonly status: SpaceStatus;
  readonly lockReason: LockReason | null;
  readonly version: number;
}

export interface SpaceAttributes {
  readonly covered?: boolean;
  readonly vehicle?: VehicleType;
  readonly sizeLabel?: string | null;
  readonly ev?: boolean;
  readonly accessible?: boolean;
  readonly tandem?: boolean;
  readonly tandemPairKey?: string | null;
}

export function setServingTowers(space: ParkingSpace, towerIds: readonly string[]): Result<ParkingSpace, DomainError> {
  const issues = new Issues();
  if (towerIds.length === 0) issues.add('servingTowerIds', 'name at least one tower');
  if (new Set(towerIds).size !== towerIds.length) issues.add('servingTowerIds', 'must not repeat a tower');
  return issues.result({ ...space, servingTowerIds: [...towerIds], version: space.version + 1 });
}

export function setSpaceAttributes(space: ParkingSpace, patch: SpaceAttributes): Result<ParkingSpace, DomainError> {
  const issues = new Issues();
  if (patch.vehicle !== undefined && !(VehicleTypes as readonly string[]).includes(patch.vehicle))
    issues.add('vehicle', 'must be car or two_wheeler');
  if (patch.sizeLabel !== undefined && patch.sizeLabel !== null && patch.sizeLabel.length > 40)
    issues.add('sizeLabel', 'is at most 40 characters');
  const tandem = patch.tandem ?? space.tandem;
  const pairKey = patch.tandemPairKey === undefined ? (space.tandemPairKey ?? null) : patch.tandemPairKey;
  if (pairKey !== null) {
    if (pairKey.trim() === '' || pairKey.length > 40) issues.add('tandemPairKey', 'is 1 to 40 characters');
    if (!tandem) issues.add('tandemPairKey', 'needs tandem to be true');
  }
  return issues.result({
    ...space,
    covered: patch.covered ?? space.covered,
    vehicle: patch.vehicle ?? space.vehicle,
    sizeLabel: patch.sizeLabel === undefined ? space.sizeLabel : patch.sizeLabel,
    ev: patch.ev ?? space.ev,
    accessible: patch.accessible ?? space.accessible,
    tandem,
    tandemPairKey: pairKey,
    version: space.version + 1,
  });
}

function move(space: ParkingSpace, to: SpaceStatus, lockReason: LockReason | null): Result<ParkingSpace, DomainError> {
  const t = SpaceStateMachine.transition(space.status, to);
  if (!t.ok) return t;
  return ok({ ...space, status: to, lockReason, version: space.version + 1 });
}

/** PRK-03: lock with a reason (reserved, sold separately, visitor or management-held). */
export function lockSpace(space: ParkingSpace, reason: LockReason): Result<ParkingSpace, DomainError> {
  if (!(LockReasons as readonly string[]).includes(reason))
    return err(invalid('lockReason', 'is not a known lock reason'));
  return move(space, 'locked', reason);
}

export function unlockSpace(space: ParkingSpace): Result<ParkingSpace, DomainError> {
  return move(space, 'assignable', null);
}

/** PRK-05: the space is allotted to a flat (status allotted). Callers create the allotment record. */
export function allotSpace(space: ParkingSpace): Result<ParkingSpace, DomainError> {
  return move(space, 'allotted', null);
}

/** PRK-08: the space is released from its flat and is assignable again. */
export function freeSpace(space: ParkingSpace): Result<ParkingSpace, DomainError> {
  return move(space, 'assignable', null);
}

/** PRK-04: an entitlement row: a unit type default, or an override for one flat. */
export interface EntitlementRow {
  readonly scope: 'unit_type' | 'unit';
  readonly scopeId: string;
  readonly spaces: number;
  readonly requiresAccessible: boolean;
  readonly requiresEv: boolean;
}

export interface ResolvedEntitlement {
  readonly spaces: number;
  readonly requiresAccessible: boolean;
  readonly requiresEv: boolean;
}

export function setEntitlements(rows: readonly EntitlementRow[]): Result<EntitlementRow[], DomainError> {
  const issues = new Issues();
  const keys = new Set<string>();
  for (const r of rows) {
    if (!Number.isInteger(r.spaces) || r.spaces < 0 || r.spaces > 10)
      issues.add('spaces', 'must be a whole number from 0 to 10');
    const key = `${r.scope}:${r.scopeId}`;
    if (keys.has(key)) issues.add('scopeId', 'has two entitlements');
    keys.add(key);
  }
  return issues.result([...rows]);
}

/** PRK-04: a flat's own override wins; otherwise its unit type's entitlement; otherwise none. */
export function resolveEntitlement(
  unit: { readonly id: string; readonly unitTypeId: string },
  typeRows: readonly EntitlementRow[],
  unitRows: readonly EntitlementRow[],
): ResolvedEntitlement {
  const row =
    unitRows.find((r) => r.scope === 'unit' && r.scopeId === unit.id) ??
    typeRows.find((r) => r.scope === 'unit_type' && r.scopeId === unit.unitTypeId);
  if (!row) return { spaces: 0, requiresAccessible: false, requiresEv: false };
  return { spaces: row.spaces, requiresAccessible: row.requiresAccessible, requiresEv: row.requiresEv };
}

/** BR-PRK-03: a flat is matched only to a space whose serving towers include one of the flat's ancestors. */
export function flatMatchesSpace(
  flatAncestry: readonly string[],
  space: { readonly servingTowerIds: readonly string[] },
): boolean {
  return space.servingTowerIds.some((t) => flatAncestry.includes(t));
}

/**
 * BR-PRK-01 / BR-PRK-03 for a single manual allotment: the space must be assignable, the target a
 * flat, and the space must serve the flat's tower.
 */
export function validateManualAllotment(
  space: ParkingSpace,
  flat: { readonly kind: UnitKind; readonly ancestry: readonly string[] },
): Result<true, DomainError> {
  if (flat.kind !== 'flat') return err(invalid('unitId', 'must be a flat'));
  if (space.status === 'allotted')
    return err(domainError(SPACE_ALREADY_ALLOTTED, 'The space is already allotted to a flat'));
  if (space.status !== 'assignable') return err(domainError(SPACE_NOT_ASSIGNABLE, `The space is ${space.status}`));
  if (!flatMatchesSpace(flat.ancestry, space))
    return err(domainError(SERVING_TAG_MISMATCH, "The space does not serve the flat's tower (BR-PRK-03)"));
  return ok(true);
}
