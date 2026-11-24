/**
 * BIL-07 / BIL-13 storage keys (ADR-0008, CLAUDE.md section 7): every key names UUIDs only, never a sequential number, a name
 * or a unit code. A key is built from ids the caller already holds, and a value that is not a UUID is refused here, so no
 * caller can put a number into a key by mistake.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function uuid(name: string, value: string): string {
  if (!UUID.test(value)) throw new Error(`${name} is not a UUID; storage keys name ids only (ADR-0008)`);
  return value;
}

/** receivables/{tenantId}/{propertyId}/invoices/{id}.pdf: the rendered PDF of one invoice (BIL-07). */
export function invoicePdfKey(tenantId: string, propertyId: string, invoiceId: string): string {
  return `receivables/${uuid('tenantId', tenantId)}/${uuid('propertyId', propertyId)}/invoices/${uuid('invoiceId', invoiceId)}.pdf`;
}

/** receivables/{tenantId}/{propertyId}/statements/{id}.pdf: the rendered PDF of one statement export (BIL-13). */
export function statementPdfKey(tenantId: string, propertyId: string, exportId: string): string {
  return `receivables/${uuid('tenantId', tenantId)}/${uuid('propertyId', propertyId)}/statements/${uuid('exportId', exportId)}.pdf`;
}
