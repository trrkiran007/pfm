/**
 * The RFC 4180 parser and formula-safe CSV output moved to the shared kernel (PRP-04, MEM-05 reuse).
 * Re-exported here so existing registry imports keep working; new code imports from shared-kernel.
 */
export { MAX_CSV_ROWS, csvCell, parseCsv, renderCsv } from '@propsquare/shared-kernel';
export type { CsvRow, ParsedCsv } from '@propsquare/shared-kernel';
