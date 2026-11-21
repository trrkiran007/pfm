/**
 * API-08 trimmed payloads: `fields` keeps only the named top-level fields (`id` always kept);
 * `include` embeds optional related data the endpoint offers. Unknown names are ignored.
 */
export function parseList(v: string | undefined): Set<string> {
  return new Set(
    (v ?? '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),
  );
}

export function shape<T extends Record<string, unknown>>(obj: T, fields: Set<string>): Partial<T> {
  if (fields.size === 0) return obj;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(obj)) if (k === 'id' || fields.has(k)) out[k] = obj[k];
  return out as Partial<T>;
}

export const pageInfo = (nextCursor: string | null) => ({ nextCursor, hasNextPage: nextCursor !== null });
