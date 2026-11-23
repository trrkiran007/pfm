import { describe, expect, it } from 'vitest';
import { API_BASE_PATH } from '../common';
import { generateOpenApiDocument } from '../openapi-registry';
import { V1_ROUTES, type RouteDef } from './routes';

/**
 * Independent contract check for I4 slice 1 against CLAUDE.md section 8 and API-08: every read accepts `fields` and
 * `include`; lists use cursor pagination in connection style (`limit`, `cursor`, `items` and `pageInfo`), no offset.
 */
const RECEIVABLES_READS = V1_ROUTES.filter((r) => r.tag === 'billing' && r.method === 'get');
const isList = (r: RouteDef) => !r.path.endsWith('}') && !r.path.endsWith('billing-settings');
const queryNames = (r: RouteDef): string[] =>
  Object.keys((r.query as { shape?: Record<string, unknown> } | undefined)?.shape ?? {});
const responseFields = (r: RouteDef): string[] =>
  Object.keys((r.response as { shape?: Record<string, unknown> } | undefined)?.shape ?? {});

const doc = generateOpenApiDocument('0.0.0-test');
const documentedParams = (r: RouteDef): string[] => {
  const op = (doc.paths?.[`${API_BASE_PATH}${r.path}`] as Record<string, { parameters?: { name?: string }[] }>)[
    r.method
  ];
  return (op?.parameters ?? []).map((p) => p.name ?? '');
};

describe('API-08 every receivables read accepts fields and include', () => {
  it('API-08: the slice has read operations to check', () => {
    expect(RECEIVABLES_READS.length).toBe(12);
  });
  it.each(RECEIVABLES_READS.map((r) => [r.operationId, r] as const))(
    'API-08: %s accepts fields and include, in the schema and in the OpenAPI document',
    (_id, route) => {
      expect(queryNames(route)).toEqual(expect.arrayContaining(['fields', 'include']));
      expect(documentedParams(route)).toEqual(expect.arrayContaining(['fields', 'include']));
    },
  );
});

describe('CLAUDE.md section 8 lists use cursor pagination in connection style', () => {
  const lists = RECEIVABLES_READS.filter(isList);
  it('section 8: the slice has seven list operations (collecting entities, number series, catalogue, runs)', () => {
    expect(lists.map((r) => r.operationId).sort()).toEqual([
      'listChargeHeads',
      'listCollectingEntities',
      'listFeePlanAssignments',
      'listFeePlans',
      'listInvoiceRunItems',
      'listInvoiceRuns',
      'listNumberSeries',
    ]);
  });
  it.each(lists.map((r) => [r.operationId, r] as const))(
    'section 8: %s takes limit and cursor and answers items with pageInfo',
    (_id, route) => {
      expect(queryNames(route)).toEqual(expect.arrayContaining(['limit', 'cursor']));
      expect(documentedParams(route)).toEqual(expect.arrayContaining(['limit', 'cursor']));
      expect(responseFields(route)).toEqual(expect.arrayContaining(['items', 'pageInfo']));
    },
  );
  it.each(lists.map((r) => [r.operationId, r] as const))('section 8: %s offers no offset pagination', (_id, route) => {
    expect(queryNames(route).filter((n) => /^(offset|page|skip)$/i.test(n))).toEqual([]);
  });
});
