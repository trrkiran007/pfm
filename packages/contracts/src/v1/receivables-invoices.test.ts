import { describe, expect, it } from 'vitest';
import { API_BASE_PATH } from '../common';
import { generateOpenApiDocument } from '../openapi-registry';
import { codesOf, V1_ROUTES, type RouteDef } from './routes';

/**
 * I4 slice 2 contract (BIL-07, BIL-08, BIL-10; API-08, CLAUDE.md section 8, ADR-0007, ADR-0008). The slice-2 operations carry
 * their own tag, so the slice-1 snapshot assertions in receivables-conventions.test.ts stay exactly as they were. The same
 * rules are checked here for the operations of this slice.
 */
const INVOICING = V1_ROUTES.filter((r) => r.tag === 'invoicing');
const READS = INVOICING.filter((r) => r.method === 'get');
const LISTS = READS.filter((r) => !r.path.endsWith('}'));

const queryNames = (r: RouteDef): string[] =>
  Object.keys((r.query as { shape?: Record<string, unknown> } | undefined)?.shape ?? {});
const responseFields = (r: RouteDef): string[] =>
  Object.keys((r.response as { shape?: Record<string, unknown> } | undefined)?.shape ?? {});
const fieldsOf = (schema: unknown): string[] => {
  const shape = (schema as { shape?: Record<string, unknown> } | undefined)?.shape;
  return shape ? Object.keys(shape) : [];
};

const doc = generateOpenApiDocument('0.0.0-test');
const documentedParams = (r: RouteDef): string[] => {
  const op = (doc.paths?.[`${API_BASE_PATH}${r.path}`] as Record<string, { parameters?: { name?: string }[] }>)[
    r.method
  ];
  return (op?.parameters ?? []).map((p) => p.name ?? '');
};

describe('I4 slice 2 invoicing operations are in the contract', () => {
  it('BIL-08 / BIL-10 / BIL-07: the six operations are present', () => {
    expect(INVOICING.map((r) => r.operationId).sort()).toEqual([
      'cancelInvoice',
      'createInvoice',
      'getAccount',
      'getInvoice',
      'listAccounts',
      'listInvoices',
    ]);
  });

  it('CLAUDE.md section 4: every invoicing operation is authenticated and under the billing module path', () => {
    for (const r of INVOICING) {
      expect(r.auth, r.operationId).toBe(true);
      expect(r.path.startsWith('/properties/{propertyId}/'), r.operationId).toBe(true);
    }
  });
});

describe('API-08 every invoicing read accepts fields and include', () => {
  it.each(READS.map((r) => [r.operationId, r] as const))(
    'API-08: %s accepts fields and include, in the schema and in the OpenAPI document',
    (_id, route) => {
      expect(queryNames(route)).toEqual(expect.arrayContaining(['fields', 'include']));
      expect(documentedParams(route)).toEqual(expect.arrayContaining(['fields', 'include']));
    },
  );
});

describe('CLAUDE.md section 8 list reads use cursor pagination in connection style', () => {
  it('section 8: the slice has two list operations', () => {
    expect(LISTS.map((r) => r.operationId).sort()).toEqual(['listAccounts', 'listInvoices']);
  });
  it.each(LISTS.map((r) => [r.operationId, r] as const))(
    'section 8: %s takes limit and cursor and answers items with pageInfo',
    (_id, route) => {
      expect(queryNames(route)).toEqual(expect.arrayContaining(['limit', 'cursor']));
      expect(documentedParams(route)).toEqual(expect.arrayContaining(['limit', 'cursor']));
      expect(responseFields(route)).toEqual(expect.arrayContaining(['items', 'pageInfo']));
    },
  );
  it.each(LISTS.map((r) => [r.operationId, r] as const))('section 8: %s offers no offset pagination', (_id, route) => {
    expect(queryNames(route).filter((n) => /^(offset|page|skip)$/i.test(n))).toEqual([]);
  });
});

describe('ADR-0008 numbers are never identifiers (invoicing operations)', () => {
  it.each(INVOICING.map((r) => [r.operationId, r] as const))(
    'ADR-0008: %s has no path, query or body field named for a document number',
    (_id, route) => {
      // N1: the staff list of invoices takes the exact `number` query (and nothing else of that name).
      const queryNames =
        route.operationId === 'listInvoices'
          ? fieldsOf(route.query).filter((n) => n !== 'number')
          : fieldsOf(route.query);
      const names = [...fieldsOf(route.params), ...queryNames, ...fieldsOf(route.body)];
      expect(
        names.filter((n) => /^(number|invoiceNumber|receiptNumber|documentNumber|invoiceNo|receiptNo)$/i.test(n)),
      ).toEqual([]);
    },
  );
});

describe('ADR-0007 the money writes are idempotent and document their key codes', () => {
  it.each(['createInvoice', 'cancelInvoice'])(
    'ADR-0007: %s is idempotent and documents a missing key as 400',
    (operationId) => {
      const route = INVOICING.find((r) => r.operationId === operationId)!;
      expect(route.idempotent).toBe(true);
      expect(codesOf(route)[400]).toEqual(expect.arrayContaining(['IDEMPOTENCY_KEY_REQUIRED']));
    },
  );
});

describe('C1 the documented codes are those the invoicing operations answer', () => {
  const ANSWERS: Record<string, Record<number, string[]>> = {
    createInvoice: {
      404: ['NOT_FOUND'],
      409: ['ENTITY_CHANGE_PENDING', 'CONFLICT'],
      422: ['NO_COLLECTING_ENTITY', 'PROPERTY_ARCHIVED'],
    },
    cancelInvoice: {
      404: ['NOT_FOUND'],
      409: ['VERSION_CONFLICT', 'INVALID_STATE', 'CONFLICT'],
      422: ['INVOICE_HAS_ALLOCATIONS', 'PROPERTY_ARCHIVED'],
    },
    getInvoice: { 404: ['NOT_FOUND'] },
    getAccount: { 404: ['NOT_FOUND'] },
  };
  it.each(Object.entries(ANSWERS))('C1: %s documents the codes its use case can answer', (operationId, expected) => {
    const route = INVOICING.find((r) => r.operationId === operationId)!;
    const codes = codesOf(route) as Record<number, readonly string[]>;
    for (const [status, list] of Object.entries(expected))
      for (const code of list) expect(codes[Number(status)] ?? [], `${status} ${code}`).toContain(code);
  });

  it('M5 / ADR-0008: only createInvoice documents the number-series exhaustion code (422), because it takes the sequence', () => {
    const create = INVOICING.find((r) => r.operationId === 'createInvoice')!;
    expect((codesOf(create) as Record<number, readonly string[]>)[422]).toContain('NUMBER_SERIES_EXHAUSTED');
    for (const route of INVOICING.filter((r) => r.operationId !== 'createInvoice'))
      expect(Object.values(codesOf(route)).flat(), route.operationId).not.toContain('NUMBER_SERIES_EXHAUSTED');
  });

  it('M5 / R1 / R2 / C1: createInvoice documents every 422 its posting can answer, and cancelInvoice the 409 INVALID_STATE', () => {
    const create = codesOf(INVOICING.find((r) => r.operationId === 'createInvoice')!) as Record<
      number,
      readonly string[]
    >;
    for (const code of [
      'NUMBER_SERIES_EXHAUSTED',
      'TAX_REGISTRATION_REQUIRED',
      'AMOUNT_OUT_OF_RANGE',
      'UNIT_BLOCKED',
      'UNIT_NOT_BILLABLE',
    ])
      expect(create[422], code).toContain(code);
    const cancel = codesOf(INVOICING.find((r) => r.operationId === 'cancelInvoice')!) as Record<
      number,
      readonly string[]
    >;
    expect(cancel[409]).toContain('INVALID_STATE');
  });
});
