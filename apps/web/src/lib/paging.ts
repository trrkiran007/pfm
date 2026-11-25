/**
 * m7: the pickers read every page of a cursor connection (API-08, `limit` is at most 200 per page). Pure: the caller
 * supplies the page request, so the rule is tested without the network.
 */

export interface PageInfo {
  hasNextPage: boolean;
  nextCursor?: string | null;
}

export interface PageResponse<T> {
  items: T[];
  pageInfo: PageInfo;
}

/** A page answer in the generated client's shape: data on success, the error envelope otherwise. */
export interface PageResult<T> {
  data?: PageResponse<T>;
  error?: unknown;
}

export type ReadAllResult<T> = { ok: true; items: T[] } | { ok: false; error: unknown };

/**
 * Reads all pages in order. A failed page ends the read with its error, and so does a cursor that does not advance:
 * the caller never receives a silently truncated list.
 */
export async function readAllPages<T>(
  fetchPage: (cursor: string | undefined) => Promise<PageResult<T>>,
): Promise<ReadAllResult<T>> {
  const items: T[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    // m-e: a fetch that throws (no answer) is the same failure as an answer without data, never an unhandled rejection.
    let answer: PageResult<T>;
    try {
      answer = await fetchPage(cursor);
    } catch {
      return { ok: false, error: { error: { code: 'NETWORK' } } };
    }
    const { data, error } = answer;
    if (!data) return { ok: false, error: error ?? { error: { code: 'NETWORK' } } };
    items.push(...data.items);
    if (!data.pageInfo.hasNextPage) return { ok: true, items };
    const next = data.pageInfo.nextCursor;
    if (!next || cursors.has(next)) {
      return { ok: false, error: { error: { code: 'PAGING_CURSOR_REPEATED', message: 'The list did not advance.' } } };
    }
    cursors.add(next);
    cursor = next;
  }
}
