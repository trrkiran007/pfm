/**
 * Published interface of the property-registry context (ADR-0005). Other contexts (residency, receivables
 * for invoice-run snapshots, the API for usage) depend on THIS file only. Queries are read-only, run in
 * their own transaction and may be stale; they never rely on consistency with another context.
 */

export interface UnitFact {
  readonly id: string;
  readonly code: string;
  readonly unitTypeId: string;
  readonly unitTypeName: string;
  /** Area as a decimal string with two places, or null. */
  readonly area: string | null;
  readonly areaUom: 'sqft' | 'sqm' | null;
  readonly status: 'occupied' | 'vacant' | 'blocked';
  readonly structureNodeId: string | null;
  /** Ancestor node ids from the root down to the unit's node (inclusive). */
  readonly ancestry: readonly string[];
  readonly parentUnitId: string | null;
  /** BR-PRK-08 (additive): true when the unit is a parking space; a parking space is never invoiced on its own. */
  readonly isParkingSpace: boolean;
}

export interface ParkingAllotmentFact {
  readonly allotmentId: string;
  readonly spaceUnitId: string;
  readonly spaceCode: string;
  readonly unitId: string;
  readonly allottedAt: string;
  readonly covered: boolean;
  readonly vehicle: 'car' | 'two_wheeler';
  readonly ev: boolean;
  readonly accessible: boolean;
  readonly tandem: boolean;
}

/** I4 slice 4 (BIL-03): a unit type of the property, as a fee plan assignment target. */
export interface UnitTypeFact {
  readonly id: string;
  readonly name: string;
}

export interface PropertyRegistryQueries {
  /** I4 slice 4 (BIL-03): the unit types of the property among the given ids; a type it lacks is absent (never another property's). */
  getUnitTypes(tenantId: string, propertyId: string, typeIds: readonly string[]): Promise<UnitTypeFact[]>;
  /** Unit facts for the given units, or every flat and other unit of the property when `unitIds` is null. */
  getUnitFacts(tenantId: string, propertyId: string, unitIds: readonly string[] | null): Promise<UnitFact[]>;
  /** Ordered ancestor ids (root → node, inclusive) for each node id; unknown nodes are omitted. */
  getStructureAncestry(
    tenantId: string,
    propertyId: string,
    nodeIds: readonly string[],
  ): Promise<Record<string, string[]>>;
  /** Space ↔ flat pairs active at `asOf`, optionally limited to some flats. */
  getParkingAllotments(
    tenantId: string,
    propertyId: string,
    asOf: Date,
    flatUnitIds: readonly string[] | null,
  ): Promise<ParkingAllotmentFact[]>;
  /** ORG-06 usage: units of all properties of the tenant (flats, other units and parking spaces). */
  countUnits(tenantId: string): Promise<number>;
  /** Which of the given unit ids exist in this property (residency validates unit links through this). */
  unitsExist(tenantId: string, propertyId: string, unitIds: readonly string[]): Promise<string[]>;
  /** Batch lookup for CSV imports: unit id keyed by lower-case code; unknown codes are omitted. */
  unitIdsByCodes(tenantId: string, propertyId: string, codes: readonly string[]): Promise<Record<string, string>>;
}
