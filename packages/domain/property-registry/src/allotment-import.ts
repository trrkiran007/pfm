import type { ParsedCsv } from '@propsquare/shared-kernel';
import type { RowError } from './unit-import';
import { flatMatchesSpace, type SpaceStatus } from './parking';
import type { UnitKind } from './units';

/** PRK-06: the builder's offline allotment, one flat per space per row. */
export const ALLOTMENT_IMPORT_HEADERS = ['spaceCode', 'flatCode'] as const;

export interface AllotmentImportLookups {
  /** Keys: lower-case space codes. */
  readonly spaceByCode: ReadonlyMap<
    string,
    { readonly unitId: string; readonly status: SpaceStatus; readonly servingTowerIds: readonly string[] }
  >;
  /** Keys: lower-case flat codes; ancestry is the flat's structure path ids. */
  readonly flatByCode: ReadonlyMap<
    string,
    { readonly unitId: string; readonly kind: UnitKind; readonly ancestry: readonly string[] }
  >;
}

export interface ValidAllotmentRow {
  readonly line: number;
  readonly spaceUnitId: string;
  readonly unitId: string;
}

/**
 * PRK-06 / BR-PRK-09: validate an imported allotment with the same rules as manual allotment and the
 * draw. Rows that fail BR-PRK-01 (space already allotted, or repeated in the file) or BR-PRK-03
 * (serving tags) are rejected and reported; nothing is written by this function.
 */
export function planAllotmentImport(
  parsed: ParsedCsv,
  lookups: AllotmentImportLookups,
): { valid: ValidAllotmentRow[]; errors: RowError[] } {
  const missing = ALLOTMENT_IMPORT_HEADERS.filter((h) => !parsed.headers.includes(h));
  if (missing.length > 0) return { valid: [], errors: [{ line: 1, message: `missing column: ${missing.join(', ')}` }] };
  const valid: ValidAllotmentRow[] = [];
  const errors: RowError[] = [];
  const usedInFile = new Set<string>();
  for (const row of parsed.rows) {
    const c = row.cells;
    const fail = (field: string, message: string) => errors.push({ line: row.line, field, message });
    const spaceKey = (c.spaceCode ?? '').trim().toLowerCase();
    const flatKey = (c.flatCode ?? '').trim().toLowerCase();
    if (spaceKey === '') {
      fail('spaceCode', 'is required');
      continue;
    }
    if (flatKey === '') {
      fail('flatCode', 'is required');
      continue;
    }
    const space = lookups.spaceByCode.get(spaceKey);
    if (!space) {
      fail('spaceCode', 'is not a parking space of this property');
      continue;
    }
    if (usedInFile.has(spaceKey)) {
      fail('spaceCode', 'is already allotted in this file (BR-PRK-01)');
      continue;
    }
    if (space.status !== 'assignable') {
      fail('spaceCode', `is ${space.status}, not assignable`);
      continue;
    }
    const flat = lookups.flatByCode.get(flatKey);
    if (!flat) {
      fail('flatCode', 'is not a flat of this property');
      continue;
    }
    if (flat.kind !== 'flat') {
      fail('flatCode', 'must be a flat, not a parking space');
      continue;
    }
    if (!flatMatchesSpace(flat.ancestry, { servingTowerIds: space.servingTowerIds })) {
      fail('spaceCode', "does not serve the flat's tower (BR-PRK-03)");
      continue;
    }
    usedInFile.add(spaceKey);
    valid.push({ line: row.line, spaceUnitId: space.unitId, unitId: flat.unitId });
  }
  return { valid, errors };
}
