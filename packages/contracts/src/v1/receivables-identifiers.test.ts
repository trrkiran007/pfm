import { describe, expect, it } from 'vitest';
import { V1_ROUTES, type RouteDef } from './routes';

/**
 * ADR-0008 contract rule: a human-visible document number is never a lookup key. No path parameter, query parameter or
 * request body field of any operation carries a document number. The one allowance (addendum A1) is the `number` query
 * filter on the staff list endpoints of invoices and receipts (receipts from I5 slice 7, OQ-116 owner ruling 2026-11-26).
 */
const DOCUMENT_NUMBER_NAME = /^(number|invoiceNumber|receiptNumber|documentNumber|invoiceNo|receiptNo)$/i;
const RCV = V1_ROUTES.filter((r) => r.tag === 'billing');

const fieldsOf = (schema: unknown): string[] => {
  const shape = (schema as { shape?: Record<string, unknown> } | undefined)?.shape;
  return shape ? Object.keys(shape) : [];
};

describe('ADR-0008 numbers are never identifiers (contract)', () => {
  it('ADR-0008: the receivables operations are present in the contract', () => {
    expect(RCV.length).toBeGreaterThanOrEqual(9);
  });

  it.each(V1_ROUTES.map((r) => [r.operationId, r] as const))(
    'ADR-0008: %s has no path, query or body field named for a document number',
    (_id, route: RouteDef) => {
      // N1: the staff list of invoices takes the exact `number` query and no other name of that kind; OQ-116: so does the
      // staff list of receipts.
      const queryNames =
        route.operationId === 'listInvoices' || route.operationId === 'listReceipts'
          ? fieldsOf(route.query).filter((n) => n !== 'number')
          : fieldsOf(route.query);
      const names = [...fieldsOf(route.params), ...queryNames, ...fieldsOf(route.body)];
      expect(names.filter((n) => DOCUMENT_NUMBER_NAME.test(n))).toEqual([]);
      // A path segment named for a document number (not a resource such as `number-series`, which is a counter set).
      expect(
        route.path.split('/').filter((seg) => /^(number|invoiceNumber|receiptNumber|invoiceNo|receiptNo)$/i.test(seg)),
      ).toEqual([]);
    },
  );

  it('N1 / ADR-0008: exactly the staff list of invoices takes the number filter; no /me, public or other operation does', () => {
    const withNumber = V1_ROUTES.filter((r) => fieldsOf(r.query).includes('number'));
    expect(withNumber.map((r) => r.operationId)).toEqual(['listInvoices', 'listReceipts']);
    expect(withNumber.every((r) => !r.path.includes('/me/') && !r.path.includes('/public'))).toBe(true);
  });
});
