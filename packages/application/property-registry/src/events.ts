/** Events published by the property-registry context (ADR-0006). Payloads change additively only. */
export const PropertyRegistryEvents = {
  UnitCreated: 'property-registry.unit.created.v1',
  UnitUpdated: 'property-registry.unit.updated.v1',
  ParkingAllotmentChanged: 'property-registry.parking-allotment.changed.v1',
  ParkingDrawConfirmed: 'property-registry.parking-draw.confirmed.v1',
} as const;
