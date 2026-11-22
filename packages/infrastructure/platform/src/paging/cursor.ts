/**
 * API-08: a cursor is client input. Every value is checked for the type of the column it will be compared with, so a
 * forged cursor cannot reach a cast in SQL. An invalid cursor is treated like an undecodable one: the first page.
 */
export type CursorKind = 'uuid' | 'instant' | 'text';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const NUL = String.fromCharCode(0);

const VALID: Readonly<Record<CursorKind, (value: string) => boolean>> = {
  uuid: (v) => UUID.test(v),
  // The encoders write Date#toISOString; the round trip rejects impossible dates such as 31 February.
  instant: (v) => {
    if (!ISO_INSTANT.test(v)) return false;
    const at = new Date(v);
    return !Number.isNaN(at.getTime()) && at.toISOString() === v;
  },
  text: (v) => !v.includes(NUL),
};

/** The decoded values when there is exactly one valid value per kind, otherwise null. */
export function checkedCursor(values: unknown, kinds: readonly CursorKind[]): string[] | null {
  if (!Array.isArray(values) || values.length !== kinds.length) return null;
  const ok = kinds.every((kind, i) => {
    const value: unknown = values[i];
    return typeof value === 'string' && VALID[kind](value);
  });
  return ok ? (values as string[]) : null;
}
