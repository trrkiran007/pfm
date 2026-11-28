import { describe, expect, it } from 'vitest';
import { API_BASE_PATH } from '../common';
import { generateOpenApiDocument } from '../openapi-registry';
import { DailyCollectionsQuery, DailyCollectionsView } from './receivables-collections';
import { examples } from './receivables-collections-docs';
import { ReceiptListQuery } from './receivables-payments';
import { codesOf, V1_ROUTES } from './routes';

/**
 * I5 slice 7 contracts (PAY-10, OQ-99, ADR-0008 A1, OQ-116, RCT-02, API-08, NFR-07): the staff daily collection summary
 * `GET /properties/{propertyId}/collections/daily` (one optional property-local date, the read parameters, nothing else; an
 * answer of integer minor units with the currency) and the exact receipt `number` filter on the staff receipt list only.
 */
const route = (operationId: string) => {
  const r = V1_ROUTES.find((x) => x.operationId === operationId);
  if (!r) throw new Error(`no route ${operationId}`);
  return r;
};
const doc = generateOpenApiDocument('0.0.0-test') as unknown as {
  paths: Record<
    string,
    Record<string, { parameters?: { name: string; in: string }[]; responses: Record<string, unknown> }>
  >;
};

const isMinorInteger = (v: unknown): boolean => typeof v === 'number' && Number.isSafeInteger(v);
function moneyLeaves(value: unknown, path = ''): { path: string; value: unknown }[] {
  if (Array.isArray(value)) return value.flatMap((x, i) => moneyLeaves(x, `${path}[${i}]`));
  if (value && typeof value === 'object')
    return Object.entries(value).flatMap(([k, v]) =>
      /Minor$/.test(k) ? [{ path: `${path}.${k}`, value: v }] : moneyLeaves(v, `${path}.${k}`),
    );
  return [];
}

describe('PAY-10 the daily collection summary route', () => {
  it('PAY-10: a staff GET under the property, never /me or public, documented with 400, 403, 404 and 429', () => {
    const r = route('getDailyCollections');
    expect(r).toMatchObject({ method: 'get', path: '/properties/{propertyId}/collections/daily', auth: true });
    expect(r.requirements).toEqual(expect.arrayContaining(['PAY-10', 'OQ-99']));
    expect(Object.keys(codesOf(r)).map(Number).sort()).toEqual([400, 403, 404, 429]);
    expect(codesOf(r)[429]).toEqual(['RATE_LIMITED']);
    const op = doc.paths[`${API_BASE_PATH}/properties/{propertyId}/collections/daily`]!.get!;
    expect(Object.keys(op.responses).sort()).toEqual(expect.arrayContaining(['200', '400', '403', '404', '429']));
  });

  it('PAY-10 / API-08: the query is one optional date plus fields and include; anything else is refused', () => {
    expect(Object.keys(DailyCollectionsQuery.shape).sort()).toEqual(['date', 'fields', 'include']);
    expect(DailyCollectionsQuery.safeParse({}).success).toBe(true);
    expect(DailyCollectionsQuery.safeParse({ date: '2026-11-27' }).success).toBe(true);
    for (const bad of [
      { date: '2026-02-30' },
      { date: '27-11-2026' },
      { from: '2026-11-01' },
      { number: 'RCT/2627/000001' },
    ])
      expect(DailyCollectionsQuery.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it('BR-MNY-01: every amount of the example is an integer of minor units and the example matches the schema', () => {
    const parsed = DailyCollectionsView.safeParse(examples.getDailyCollections.response);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    const leaves = moneyLeaves(examples.getDailyCollections.response);
    expect(leaves.length).toBeGreaterThan(10);
    for (const l of leaves) expect(isMinorInteger(l.value), l.path).toBe(true);
    expect(examples.getDailyCollections.response.currency).toBe('INR');
  });

  it('PAY-10: the answer names no receipt or invoice number and no payer; collectors are a kind, a user id and a display name', () => {
    const shape = DailyCollectionsView.shape;
    expect(Object.keys(shape).sort()).toEqual(
      [
        'byCollector',
        'byMode',
        'cells',
        'currency',
        'date',
        'pending',
        'propertyId',
        'reversals',
        'timezone',
        'totals',
      ].sort(),
    );
    const text = JSON.stringify(examples.getDailyCollections.response);
    expect(text).not.toMatch(/RCT\/|INV\/|"number"|accountId|memberId|unitId/);
    const collector = examples.getDailyCollections.response.byCollector[0]!.collector;
    expect(Object.keys(collector).sort()).toEqual(['displayName', 'kind', 'userId']);
  });
});

describe('ADR-0008 A1 / OQ-116 the receipt number filter', () => {
  it('ADR-0008 A1: the staff receipt list takes an exact number of the invoice filter format, documented with 429', () => {
    expect(Object.keys(ReceiptListQuery.shape)).toContain('number');
    expect(ReceiptListQuery.safeParse({ number: 'RCT/2627/000001' }).success).toBe(true);
    for (const bad of ['RCT-2627-000001', 'rct/2627/000001', 'RCT/2627/1', '', 'ABCDE/2627/000001'])
      expect(ReceiptListQuery.safeParse({ number: bad }).success, bad).toBe(false);
    expect(codesOf(route('listReceipts'))[429]).toEqual(['RATE_LIMITED']);
    const op = doc.paths[`${API_BASE_PATH}/properties/{propertyId}/receipts`]!.get!;
    expect((op.parameters ?? []).filter((p) => p.in === 'query').map((p) => p.name)).toContain('number');
  });

  it('ADR-0008 A1: no /me or public operation and no path names a number', () => {
    for (const r of V1_ROUTES.filter((x) => x.path.startsWith('/me') || x.path.startsWith('/public')))
      expect(Object.keys((r.query as { shape?: object } | undefined)?.shape ?? {}), r.operationId).not.toContain(
        'number',
      );
  });
});
