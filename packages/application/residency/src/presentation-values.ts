/**
 * OQ-61: the domain types and helpers the API presentation maps. The API reads them through this package, so
 * `apps/api` never imports the residency domain directly (CLAUDE.md section 4, presentation).
 */
export type { Member, Occupancy } from '@propsquare/domain-residency';
