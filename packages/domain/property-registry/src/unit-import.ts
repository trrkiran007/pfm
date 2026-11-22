import type { ParsedCsv } from '@propsquare/shared-kernel';
import { parseArea, AreaUoms, UnitStatuses, type AreaUom, type UnitKind, type UnitStatus } from './units';
import { canHoldUnitKind, type NodeKind } from './structure';

/** PRP-04: columns of the unit import. `structurePath` is the node names from the top, e.g. `Tower A/5`. */
export const UNIT_IMPORT_HEADERS = [
  'code',
  'unitType',
  'structurePath',
  'area',
  'areaUom',
  'bedrooms',
  'status',
] as const;
const REQUIRED_HEADERS = ['code', 'unitType', 'structurePath'] as const;

/** Case-insensitive path key: `Tower A / 5` → `tower a/5`. */
export function normalizePath(path: string): string {
  return path
    .split('/')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0)
    .join('/');
}

export interface RowError {
  readonly line: number;
  readonly field?: string;
  readonly message: string;
}

export interface UnitImportLookups {
  /** Keys: lower-case unit type names. */
  readonly unitTypeByName: ReadonlyMap<string, { readonly id: string; readonly kind: UnitKind }>;
  /** Keys: normalised structure paths (see normalizePath). */
  readonly nodeByPath: ReadonlyMap<string, { readonly id: string; readonly kind: NodeKind }>;
  /** Lower-case unit codes already used in the property. */
  readonly takenCodes: ReadonlySet<string>;
}

export interface ValidUnitRow {
  readonly line: number;
  readonly code: string;
  readonly unitTypeId: string;
  readonly structureNodeId: string;
  readonly areaX100: bigint | null;
  readonly areaUom: AreaUom | null;
  readonly bedrooms: number | null;
  readonly status: UnitStatus;
}

export interface UnitImportPlan {
  readonly valid: readonly ValidUnitRow[];
  readonly errors: readonly RowError[];
}

/**
 * PRP-04: validate every row of a unit CSV without writing anything. A row is valid only when every
 * rule passes; the others are reported with their physical line number. Codes repeated in the file
 * are reported on their second occurrence.
 */
export function planUnitImport(parsed: ParsedCsv, lookups: UnitImportLookups): UnitImportPlan {
  const missing = REQUIRED_HEADERS.filter((h) => !parsed.headers.includes(h));
  if (missing.length > 0) return { valid: [], errors: [{ line: 1, message: `missing column: ${missing.join(', ')}` }] };
  const valid: ValidUnitRow[] = [];
  const errors: RowError[] = [];
  const seen = new Set<string>();
  for (const row of parsed.rows) {
    const c = row.cells;
    const fail = (field: string, message: string) => errors.push({ line: row.line, field, message });
    const code = (c.code ?? '').trim();
    if (code === '') {
      fail('code', 'is required');
      continue;
    }
    const key = code.toLowerCase();
    if (seen.has(key)) {
      fail('code', 'appears more than once in this file');
      continue;
    }
    seen.add(key);
    if (lookups.takenCodes.has(key)) {
      fail('code', 'is already used in this property');
      continue;
    }
    const type = lookups.unitTypeByName.get((c.unitType ?? '').trim().toLowerCase());
    if (!type) {
      fail('unitType', 'is not a unit type of this property');
      continue;
    }
    if (type.kind === 'parking') {
      fail('unitType', 'parking spaces are imported as allotments, not units');
      continue;
    }
    const node = lookups.nodeByPath.get(normalizePath(c.structurePath ?? ''));
    if (!node) {
      fail('structurePath', 'does not match a structure node of this property');
      continue;
    }
    if (!canHoldUnitKind(node.kind, type.kind)) {
      fail('structurePath', 'flats cannot be placed on a basement');
      continue;
    }
    let areaX100: bigint | null = null;
    let areaUom: AreaUom | null = null;
    const areaText = c.area ?? '';
    if (areaText !== '') {
      const a = parseArea(areaText);
      if (!a.ok) {
        fail('area', 'must be a decimal number with at most two places');
        continue;
      }
      if (!(AreaUoms as readonly string[]).includes(c.areaUom ?? '')) {
        fail('areaUom', 'is required with an area: sqft or sqm');
        continue;
      }
      areaX100 = a.value;
      areaUom = c.areaUom as AreaUom;
    }
    const bedText = c.bedrooms ?? '';
    let bedrooms: number | null = null;
    if (bedText !== '') {
      if (!/^\d{1,2}$/.test(bedText) || Number(bedText) > 10) {
        fail('bedrooms', 'must be a whole number from 0 to 10');
        continue;
      }
      bedrooms = Number(bedText);
    }
    const statusText = c.status ?? '';
    if (statusText !== '' && !(UnitStatuses as readonly string[]).includes(statusText)) {
      fail('status', 'must be occupied, vacant or blocked');
      continue;
    }
    valid.push({
      line: row.line,
      code,
      unitTypeId: type.id,
      structureNodeId: node.id,
      areaX100,
      areaUom,
      bedrooms,
      status: (statusText || 'vacant') as UnitStatus,
    });
  }
  return { valid, errors };
}
