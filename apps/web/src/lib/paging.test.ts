import { describe, expect, it } from 'vitest';
import { readAllPages } from './paging';

type Row = { id: string };
const rows: Row[] = Array.from({ length: 450 }, (_, i) => ({ id: `row-${i}` }));

/** A cursor connection over `rows`, shaped like the generated client's result (data or error). */
function fakePage(pageSize: number, source: Row[] = rows) {
  const calls: Array<string | undefined> = [];
  const fetchPage = async (cursor: string | undefined) => {
    calls.push(cursor);
    const start = cursor === undefined ? 0 : Number(cursor);
    const items = source.slice(start, start + pageSize);
    const next = start + pageSize < source.length ? String(start + pageSize) : null;
    return { data: { items, pageInfo: { hasNextPage: next !== null, nextCursor: next } } };
  };
  return { fetchPage, calls };
}

describe('m7 pickers read every page instead of stopping at 200 rows', () => {
  it('m7: a picker collects every page of the connection, past the first 200 rows', async () => {
    const { fetchPage, calls } = fakePage(200);
    const result = await readAllPages(fetchPage);
    expect(result).toEqual({ ok: true, items: rows });
    expect(calls).toEqual([undefined, '200', '400']);
  });

  it('m7: a single page needs one request and loses nothing', async () => {
    const { fetchPage, calls } = fakePage(200, rows.slice(0, 3));
    const result = await readAllPages(fetchPage);
    expect(result).toEqual({ ok: true, items: rows.slice(0, 3) });
    expect(calls).toEqual([undefined]);
  });

  it('m7: a failed page ends the read with its error and never returns a partial list', async () => {
    const envelope = { error: { code: 'RATE_LIMITED', message: 'slow down', details: [] } };
    let n = 0;
    const result = await readAllPages(async (cursor) => {
      n += 1;
      if (n === 2) return { error: envelope };
      return fakePage(200).fetchPage(cursor);
    });
    expect(result).toEqual({ ok: false, error: envelope });
  });

  it('m-e: a thrown page fetch (no answer) ends the read with the network error, never an unhandled rejection', async () => {
    let n = 0;
    const result = await readAllPages(async (cursor) => {
      n += 1;
      if (n === 2) throw new TypeError('Failed to fetch');
      return fakePage(200).fetchPage(cursor);
    });
    expect(result).toEqual({ ok: false, error: { error: { code: 'NETWORK' } } });
  });

  it('m7: a cursor that repeats is an error, not an endless or silently short read', async () => {
    const result = await readAllPages(async () => ({
      data: { items: [{ id: 'x' }], pageInfo: { hasNextPage: true, nextCursor: 'same' } },
    }));
    expect(result.ok).toBe(false);
  });
});
