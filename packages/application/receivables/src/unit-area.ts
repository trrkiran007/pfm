/**
 * BR-BIL-02 / BIL-02: a unit's area as integer hundredths of its unit of measure. property-registry publishes the area as a
 * two-place decimal; the receivables facts carry it as bigint hundredths. One definition for both composition roots (M7).
 */
export function areaHundredths(area: string | null): bigint | null {
  if (area === null) return null;
  const [whole = '0', fraction = ''] = area.split('.');
  return BigInt(whole) * 100n + BigInt((fraction + '00').slice(0, 2));
}
