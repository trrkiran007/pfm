import { invoicePdfKey, statementPdfKey } from '@propsquare/application-receivables';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { expectStatus } from './support/registry';
import { LINE, makeProperty, newKey, postInvoice, sql, unitBody, type PropertyFixture } from './support/receivables-s2';
import { accountOf, denialRows } from './support/receivables-s3';
import { buildWorld, freshToken, type TenantWorld, type World } from './support/world';

/**
 * I4 slice 7 part 4, staff routes (BIL-07 invoice PDF link, BIL-13 statement and statement exports, API-07 signed links,
 * BR-ACC-01 one denial row, ADR-0007 Idempotency-Key, ADR-0008 UUID-only keys). Each route: happy path, validation,
 * permission, and tenant and property isolation.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;
let token: string;
let otherPropertyToken: string;
let otherTenantToken: string;
let consumerToken: string;
let P: PropertyFixture;
let invoiceId: string;
let accountId: string;
let unpostedInvoiceId: string;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  token = await freshToken(h, a.admin);
  otherPropertyToken = await freshToken(h, a.pm2);
  otherTenantToken = await freshToken(h, b.admin);
  consumerToken = await freshToken(h, a.consumer);
  P = await makeProperty(h, token, 'Staff Docs', { unitCodes: ['D-1', 'D-2'] });
  const posted = await expectStatus(await postInvoice(h, token, P.id, unitBody(P.units['D-1']!, [LINE])), 201);
  invoiceId = posted.id as string;
  accountId = (await accountOf(h, P.id, P.units['D-1']!))!.id;
  // A second posted invoice that the worker has not rendered: its PDF link is 409 until it is (BIL-07).
  const second = await expectStatus(await postInvoice(h, token, P.id, unitBody(P.units['D-2']!, [LINE])), 201);
  unpostedInvoiceId = second.id as string;
}, 600_000);

afterAll(async () => {
  await h?.close();
});

/** Marks an invoice as rendered the way the worker does: the key is set once, to the UUID key (BIL-07). */
async function renderInvoice(id: string): Promise<string> {
  const key = invoicePdfKey(a.tenantId, P.id, id);
  await h.db.superPool.query('UPDATE receivables.invoice SET pdf_key = $2 WHERE id = $1', [id, key]);
  return key;
}

describe('BIL-07 invoice PDF link for staff (GET /invoices/{id}/pdf)', () => {
  it('BIL-07 / API-07: a rendered invoice gives a signed link whose key names a UUID, not a number', async () => {
    const key = await renderInvoice(invoiceId);
    const res = await h.get(`/properties/${P.id}/invoices/${invoiceId}/pdf`, token);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ url: expect.stringContaining(key), expiresAt: expect.any(String) });
    expect(key).toMatch(/invoices\/[0-9a-f-]{36}\.pdf$/);
    expect(Date.parse(res.body.expiresAt)).toBeGreaterThan(h.clock.now().getTime());
  });

  it('BIL-07 / API-07: an invoice whose PDF is not yet rendered is 409 INVALID_STATE, documented', async () => {
    const res = await h.get(`/properties/${P.id}/invoices/${unpostedInvoiceId}/pdf`, token);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INVALID_STATE');
  });

  it('BIL-07 validation: a path id that is not a UUID is 400', async () => {
    const res = await h.get(`/properties/${P.id}/invoices/INV-0001/pdf`, token);
    expect(res.status).toBe(400);
  });

  it('BIL-07 / BR-ACC-01: a consumer with no grant in the property is out of scope: 404 NOT_FOUND and one denial row', async () => {
    const before = Number((await denialRows(h, invoiceId))[0]!.n);
    const res = await h.get(`/properties/${P.id}/invoices/${invoiceId}/pdf`, consumerToken);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
    expect(Number((await denialRows(h, invoiceId))[0]!.n) - before).toBe(1);
    // D1 (fix 4): an unknown invoice id gives the same 404, so the refusal does not reveal existence.
    const unknown = await h.get(`/properties/${P.id}/invoices/0193a1c2-7b4e-7c1d-9f00-00000000ffff/pdf`, consumerToken);
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe('NOT_FOUND');
  });

  it('BR-ACC-01 isolation: another tenant gets 404 and exactly one denial row', async () => {
    await renderInvoice(invoiceId);
    const before = Number((await denialRows(h, invoiceId))[0]!.n);
    const res = await h.get(`/properties/${P.id}/invoices/${invoiceId}/pdf`, otherTenantToken);
    expect(res.status).toBe(404);
    expect(Number((await denialRows(h, invoiceId))[0]!.n) - before).toBe(1);
  });

  it('BR-ACC-01 isolation: a staff member of another property gets 404 and one denial row', async () => {
    const before = Number((await denialRows(h, invoiceId))[0]!.n);
    const res = await h.get(`/properties/${P.id}/invoices/${invoiceId}/pdf`, otherPropertyToken);
    expect(res.status).toBe(404);
    expect(Number((await denialRows(h, invoiceId))[0]!.n) - before).toBe(1);
  });
});

describe('BIL-13 statement for staff (GET /accounts/{id}/statement)', () => {
  it('BIL-13 / BR-MNY-04: a statement gives opening, lines with running balances, and closing', async () => {
    const res = await h.get(`/properties/${P.id}/accounts/${accountId}/statement`, token, {
      from: '2026-04-01',
      to: '2027-03-31',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ accountId, from: '2026-04-01', to: '2027-03-31', currency: 'INR' });
    expect(res.body.lines.length).toBeGreaterThan(0);
    expect(res.body.closing.balanceMinor).toBe(res.body.lines.at(-1).runningBalanceMinor);
  });

  it('BIL-13 validation: a missing or reversed range is 400', async () => {
    expect(
      (await h.get(`/properties/${P.id}/accounts/${accountId}/statement`, token, { from: '2026-04-01' })).status,
    ).toBe(400);
    expect(
      (
        await h.get(`/properties/${P.id}/accounts/${accountId}/statement`, token, {
          from: '2027-03-31',
          to: '2026-04-01',
        })
      ).status,
    ).toBe(400);
  });

  it('BIL-13 bound: a range of 367 days is refused with VALIDATION_FAILED (400, as the application reports it)', async () => {
    const res = await h.get(`/properties/${P.id}/accounts/${accountId}/statement`, token, {
      from: '2026-01-01',
      to: '2027-01-02',
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('BIL-13 isolation: another tenant gets 404 and one denial row', async () => {
    const before = Number((await denialRows(h, accountId))[0]!.n);
    const res = await h.get(`/properties/${P.id}/accounts/${accountId}/statement`, otherTenantToken, {
      from: '2026-04-01',
      to: '2026-04-30',
    });
    expect(res.status).toBe(404);
    expect(Number((await denialRows(h, accountId))[0]!.n) - before).toBe(1);
  });
});

describe('BIL-13 statement exports for staff (POST and GET statement-exports)', () => {
  const range = { from: '2026-04-01', to: '2027-03-31' };
  let exportId: string;
  let idem: string;

  it('BIL-13 / ADR-0007: a request without Idempotency-Key is 400 IDEMPOTENCY_KEY_REQUIRED', async () => {
    const res = await h.post(`/properties/${P.id}/accounts/${accountId}/statement-exports`, token, range);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('BIL-13 / BR-ACC-01 / ADR-0006: a request creates one export in state requested, and no link yet', async () => {
    idem = newKey(h);
    const res = await h.req('post', `/properties/${P.id}/accounts/${accountId}/statement-exports`, {
      token,
      body: range,
      headers: { 'Idempotency-Key': idem },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ accountId, from: range.from, to: range.to, state: 'requested', url: null });
    exportId = res.body.id as string;
  });

  it('BIL-13 / ADR-0007: the same key and payload replays the first export; another payload is 422', async () => {
    const same = await h.req('post', `/properties/${P.id}/accounts/${accountId}/statement-exports`, {
      token,
      body: range,
      headers: { 'Idempotency-Key': idem },
    });
    expect(same.status).toBe(201);
    expect(same.body.id).toBe(exportId);
    const other = await h.req('post', `/properties/${P.id}/accounts/${accountId}/statement-exports`, {
      token,
      body: { from: '2026-04-01', to: '2026-04-30' },
      headers: { 'Idempotency-Key': idem },
    });
    expect(other.status).toBe(422);
    expect(other.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('BIL-13 validation: an export of a range over 366 days is 400', async () => {
    const res = await h.req('post', `/properties/${P.id}/accounts/${accountId}/statement-exports`, {
      token,
      body: { from: '2026-01-01', to: '2027-01-02' },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(res.status).toBe(400);
  });

  it('BIL-13 / API-07: a rendered export gives a signed link keyed by its UUID', async () => {
    const key = statementPdfKey(a.tenantId, P.id, exportId);
    await h.db.superPool.query(
      `UPDATE receivables.statement_export SET state = 'rendered', pdf_key = $2, rendered_at = now() WHERE id = $1`,
      [exportId, key],
    );
    const res = await h.get(`/properties/${P.id}/accounts/${accountId}/statement-exports/${exportId}`, token);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ id: exportId, state: 'rendered', url: expect.stringContaining(key) });
  });

  it('BR-ACC-01 isolation: another tenant gets 404 for an export and one denial row', async () => {
    // The denial is logged against the account named in the path (the enter check), once.
    const before = Number((await denialRows(h, accountId))[0]!.n);
    const res = await h.get(
      `/properties/${P.id}/accounts/${accountId}/statement-exports/${exportId}`,
      otherTenantToken,
    );
    expect(res.status).toBe(404);
    expect(Number((await denialRows(h, accountId))[0]!.n) - before).toBe(1);
    expect(await sql(h, 'SELECT 1 AS one FROM receivables.statement_export WHERE id = $1', [exportId])).toHaveLength(1);
  });
});
