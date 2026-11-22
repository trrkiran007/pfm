import { PlatformErrorCodes } from '@propsquare/contracts';
import { ApiError } from './api-error';

/**
 * Connection-style cursor pages (CLAUDE.md section 8, API-08). The cursor is opaque: the base64url form of `{"after": id}`
 * for the last item of the previous page. Rows are ordered by their UUID v7 `id`. A cursor that does not decode to such
 * an id is a 400 VALIDATION_FAILED, never a server error.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const invalidCursor = () =>
  new ApiError(400, PlatformErrorCodes.VALIDATION_FAILED, 'Validation failed', [
    { field: 'cursor', message: 'is not a cursor of this list' },
  ]);

export function decodeCursor(cursor: string): string {
  let after: unknown;
  try {
    after = (JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { after?: unknown }).after;
  } catch {
    throw invalidCursor();
  }
  if (typeof after !== 'string' || !UUID_RE.test(after)) throw invalidCursor();
  return after;
}

export function encodeCursor(id: string): string {
  return Buffer.from(JSON.stringify({ after: id })).toString('base64url');
}

/** One page of rows ordered by id, after the cursor (if any). `nextCursor` is null on the last page. */
export function paginate<T extends { id: string }>(
  rows: readonly T[],
  limit: number,
  cursor: string | undefined,
): { items: T[]; nextCursor: string | null } {
  const sorted = [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const after = cursor === undefined ? null : decodeCursor(cursor);
  const start = after === null ? 0 : sorted.findIndex((r) => r.id > after);
  const from = start === -1 ? sorted.length : start;
  const items = sorted.slice(from, from + limit);
  const more = from + limit < sorted.length;
  return { items, nextCursor: more && items.length > 0 ? encodeCursor(items[items.length - 1]!.id) : null };
}
