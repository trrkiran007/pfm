import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import type { Body } from './registry';

import type { Harness } from './harness';
import { REPO_ROOT } from './db';
import { sql } from './receivables-s2';

/**
 * Independent contract-tester support for I4 slice 3. Expectations are read from the generated OpenAPI document and the
 * database, never from the code under test.
 */
const spec = JSON.parse(readFileSync(join(REPO_ROOT, 'packages/contracts/openapi/openapi.json'), 'utf8')) as {
  paths: Record<string, Record<string, { operationId: string; responses: Record<string, { description?: string }> }>>;
  components: { schemas: Record<string, { properties?: Record<string, unknown>; required?: string[] }> };
};

/** The stable codes the OpenAPI document names for one operation and status (every UPPER_SNAKE token of the description). */
export function documentedCodes(operationId: string, status: number): string[] | null {
  for (const methods of Object.values(spec.paths))
    for (const op of Object.values(methods))
      if (op.operationId === operationId) {
        const r = op.responses[String(status)];
        if (!r) return null;
        return [...(r.description ?? '').matchAll(/\b[A-Z][A-Z0-9_]{7,}\b/g)].map((m) => m[0]);
      }
  return null;
}

/** A response is documented when its status exists for the operation and its error code is named there. */
export function expectDocumented(operationId: string, res: { status: number; body: Body }, label: string): void {
  const codes = documentedCodes(operationId, res.status);
  expect(codes, `${label}: status ${res.status} is not documented for ${operationId}`).not.toBeNull();
  if (res.status >= 400 && res.body?.error?.code)
    expect(codes, `${label}: ${res.status} ${res.body.error.code} is not documented for ${operationId}`).toContain(
      res.body.error.code,
    );
}

/** The properties a component schema documents; a response must carry no other key and every required key. */
export function expectShape(schema: string, value: Record<string, unknown>, label: string): void {
  const def = spec.components.schemas[schema];
  expect(def, `${label}: schema ${schema} exists`).toBeDefined();
  const known = Object.keys(def!.properties ?? {});
  for (const k of Object.keys(value)) expect(known, `${label}: ${k} is documented on ${schema}`).toContain(k);
  for (const k of def!.required ?? []) expect(Object.keys(value), `${label}: ${k} is present`).toContain(k);
}

/** Every number in a JSON body is a safe integer when it is money (BR-MNY-01): no fractions, no exponent. */
export const isMinor = (v: unknown): boolean => typeof v === 'number' && Number.isSafeInteger(v);

/**
 * BR-MNY-04 identities of the credit model, from the tables: a lot never holds a negative remainder, the advance
 * balance equals the lots' remainders, and an invoice's paid amount equals the net of its credit applications (no
 * payments exist in I4). Also the OPN series is gapless per financial year (BR-MNY-05) and separate from INV.
 */
export async function expectCreditIdentities(h: Harness, propertyId: string, label: string): Promise<void> {
  const lots = await sql<{ id: string; account_id: string; remaining: string }>(
    h,
    `SELECT l.id, l.account_id, (l.original_minor - COALESCE(SUM(a.amount_minor), 0))::text AS remaining
       FROM receivables.advance_credit l LEFT JOIN receivables.credit_application a ON a.lot_id = l.id
      WHERE l.property_id = $1 GROUP BY l.id`,
    [propertyId],
  );
  for (const l of lots)
    expect(Number(l.remaining), `${label}: lot ${l.id} is never negative`).toBeGreaterThanOrEqual(0);
  const accounts = await sql<{ id: string; advance: string; remaining: string }>(
    h,
    `SELECT a.id, a.advance_balance_minor::text AS advance,
            COALESCE((SELECT sum(l.original_minor) FROM receivables.advance_credit l WHERE l.account_id = a.id), 0)
          - COALESCE((SELECT sum(c.amount_minor) FROM receivables.credit_application c WHERE c.account_id = a.id), 0) AS remaining
       FROM receivables.billable_account a WHERE a.property_id = $1`,
    [propertyId],
  );
  for (const a of accounts)
    expect(String(a.advance), `${label}: account ${a.id} advance equals its lots' remainders`).toBe(
      String(a.remaining),
    );
  const paid = await sql<{ id: string }>(
    h,
    `SELECT i.id FROM receivables.invoice i
      WHERE i.property_id = $1 AND i.amount_paid_minor <>
            COALESCE((SELECT sum(c.amount_minor) FROM receivables.credit_application c WHERE c.invoice_id = i.id), 0)`,
    [propertyId],
  );
  expect(paid, `${label}: invoice paid equals net credit applications`).toEqual([]);
  const settle = await sql<{ id: string; status: string }>(
    h,
    `SELECT id, status FROM receivables.invoice WHERE property_id = $1 AND status <> 'cancelled' AND NOT (
        (status = 'posted' AND amount_paid_minor = 0) OR (status = 'paid' AND amount_paid_minor = total_minor)
        OR (status = 'partially_paid' AND amount_paid_minor > 0 AND amount_paid_minor < total_minor))`,
    [propertyId],
  );
  expect(settle, `${label}: settlement state follows the allocated amount (ADR-0011)`).toEqual([]);
  // BR-MNY-05 on every series kind, the opening series included (the shared invariant checks the invoice series only).
  const series = await sql<{ id: string; kind: string; n: string; mx: string | null; d: string; nx: string }>(
    h,
    `SELECT s.id, s.series AS kind, count(i.id)::text AS n, max(i.sequence_no)::text AS mx,
            count(DISTINCT i.sequence_no)::text AS d, s.next_number::text AS nx
       FROM receivables.number_series s LEFT JOIN receivables.invoice i ON i.number_series_id = s.id
      WHERE s.property_id = $1 GROUP BY s.id`,
    [propertyId],
  );
  for (const s of series) {
    expect(s.mx ?? '0', `${label}: ${s.kind} series ${s.id} gapless`).toBe(s.n);
    expect(s.d, `${label}: ${s.kind} series ${s.id} no duplicate`).toBe(s.n);
    expect(s.nx, `${label}: ${s.kind} series ${s.id} next number`).toBe(String(Number(s.n) + 1));
  }
  const wrongKind = await sql<{ id: string }>(
    h,
    `SELECT i.id FROM receivables.invoice i JOIN receivables.number_series s ON s.id = i.number_series_id
      WHERE i.property_id = $1 AND ((i.source = 'opening') <> (s.series = 'opening'))`,
    [propertyId],
  );
  expect(wrongKind, `${label}: opening invoices sit on the opening series and nothing else does`).toEqual([]);
}
