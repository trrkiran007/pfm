/**
 * OQ-61: the domain types and helpers the API presentation maps. The API reads them through this package, so
 * `apps/api` never imports the property-registry domain directly (CLAUDE.md section 4, presentation).
 */
export { formatArea } from '@propsquare/domain-property-registry';
export type { Allotment, StructureLevel, Unit, UnitType } from '@propsquare/domain-property-registry';
