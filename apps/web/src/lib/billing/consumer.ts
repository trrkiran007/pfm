/**
 * Consumer billing helpers (BR-ACC-02). Pure: they name what the server already returned and compute no money (API-04).
 */

/** The unit codes of the consumer's own units, keyed by unit id. A unit with no code is left out. */
export function unitCodesOf(units: ReadonlyArray<{ unitId: string; unitCode: string | null }>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const unit of units) {
    if (unit.unitCode) out[unit.unitId] = unit.unitCode;
  }
  return out;
}
