import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drainMemberInvitations } from './support/consumers';
import { REPO_ROOT } from './support/db';
import { startHarness, type Harness } from './support/harness';
import { csvPost, expectStatus } from './support/registry';
import type { Body } from './support/registry';
import { expectDocumented } from './support/receivables-qa-s3';
import { LINE, makeProperty, newKey, postInvoice, unitBody, type PropertyFixture } from './support/receivables-s2';
import { accountOf } from './support/receivables-s3';
import { acceptInviteRaw, buildWorld, freshToken, switchTo, type TenantWorld } from './support/world';

/**
 * Independent contract-tester probes, I4 slice 7, OpenAPI (API-03, API-07, API-08, ADR-0007, ADR-0008, CLAUDE.md section 8).
 * Part one reads the committed document: every new route is there with its parameters, its examples (checked against the
 * schema they sit beside) and the statuses a caller can really get. Part two calls the API and demands that every status and
 * stable error code it answers is documented for that operation.
 */
type Schema = Record<string, Body>;
const doc = JSON.parse(readFileSync(join(REPO_ROOT, 'packages/contracts/openapi/openapi.json'), 'utf8')) as {
  paths: Record<string, Record<string, Body>>;
  components: { schemas: Record<string, Schema> };
};
const PREFIX = '/api/v1';

interface Route {
  readonly op: string;
  readonly method: 'get' | 'post';
  readonly path: string;
  readonly kind: 'list' | 'read' | 'pdf' | 'statement' | 'export-post' | 'export-get';
  /** Statuses a caller really receives (observed in the matrix, validation and idempotency probes). */
  readonly statuses: readonly number[];
}
const COMMON = [400, 401, 403, 404];
const ROUTES: Route[] = [
  {
    op: 'getInvoicePdfLink',
    method: 'get',
    path: '/properties/{propertyId}/invoices/{invoiceId}/pdf',
    kind: 'pdf',
    statuses: [200, ...COMMON, 409],
  },
  {
    op: 'getStatement',
    method: 'get',
    path: '/properties/{propertyId}/accounts/{accountId}/statement',
    kind: 'statement',
    statuses: [200, ...COMMON],
  },
  {
    op: 'requestStatementExport',
    method: 'post',
    path: '/properties/{propertyId}/accounts/{accountId}/statement-exports',
    kind: 'export-post',
    statuses: [201, ...COMMON, 409, 422],
  },
  {
    op: 'getStatementExport',
    method: 'get',
    path: '/properties/{propertyId}/accounts/{accountId}/statement-exports/{exportId}',
    kind: 'export-get',
    statuses: [200, ...COMMON],
  },
  { op: 'listMyAccounts', method: 'get', path: '/me/accounts', kind: 'list', statuses: [200, ...COMMON] },
  { op: 'getMyAccount', method: 'get', path: '/me/accounts/{accountId}', kind: 'read', statuses: [200, ...COMMON] },
  { op: 'listMyInvoices', method: 'get', path: '/me/invoices', kind: 'list', statuses: [200, ...COMMON] },
  { op: 'getMyInvoice', method: 'get', path: '/me/invoices/{invoiceId}', kind: 'read', statuses: [200, ...COMMON] },
  {
    op: 'getMyInvoicePdfLink',
    method: 'get',
    path: '/me/invoices/{invoiceId}/pdf',
    kind: 'pdf',
    statuses: [200, ...COMMON, 409],
  },
  {
    op: 'getMyStatement',
    method: 'get',
    path: '/me/accounts/{accountId}/statement',
    kind: 'statement',
    statuses: [200, ...COMMON],
  },
  {
    op: 'requestMyStatementExport',
    method: 'post',
    path: '/me/accounts/{accountId}/statement-exports',
    kind: 'export-post',
    statuses: [201, ...COMMON, 409, 422],
  },
  {
    op: 'getMyStatementExport',
    method: 'get',
    path: '/me/accounts/{accountId}/statement-exports/{exportId}',
    kind: 'export-get',
    statuses: [200, ...COMMON],
  },
];
const opOf = (r: Route) => doc.paths[`${PREFIX}${r.path}`]?.[r.method];
const paramNames = (op: Body) => (op.parameters ?? []).map((p: Body) => String(p.name).toLowerCase());

function resolve(s: Schema): Schema {
  if (s.$ref) return resolve(doc.components.schemas[String(s.$ref).split('/').pop()!]!);
  return s;
}
/** A small JSON-schema check (type, enum, required, properties, items, anyOf/oneOf, pattern): enough to catch a wrong example. */
function check(value: unknown, schema: Schema, at: string, errors: string[]): void {
  const s = resolve(schema);
  if (s.anyOf || s.oneOf) {
    const options = (s.anyOf ?? s.oneOf) as Schema[];
    const attempts = options.map((o) => {
      const e: string[] = [];
      check(value, o, at, e);
      return e;
    });
    if (!attempts.some((e) => e.length === 0)) errors.push(`${at}: matches none of the alternatives`);
    return;
  }
  if (s.allOf) {
    for (const o of s.allOf as Schema[]) check(value, o, at, errors);
    return;
  }
  const types: string[] = Array.isArray(s.type) ? s.type : s.type ? [s.type] : [];
  if (value === null) {
    if (types.length && !types.includes('null') && s.nullable !== true) errors.push(`${at}: null is not allowed`);
    return;
  }
  const actual = Array.isArray(value) ? 'array' : Number.isInteger(value) ? 'integer' : typeof value;
  if (types.length && !types.some((t) => t === actual || (t === 'number' && actual === 'integer')))
    errors.push(`${at}: ${actual} is not ${types.join('|')}`);
  if (s.enum && !s.enum.includes(value)) errors.push(`${at}: ${JSON.stringify(value)} is not in the enum`);
  if (typeof value === 'string' && s.pattern && !new RegExp(s.pattern).test(value))
    errors.push(`${at}: does not match ${s.pattern}`);
  if (Array.isArray(value) && s.items) value.forEach((v, i) => check(v, s.items, `${at}[${i}]`, errors));
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const k of s.required ?? []) if (!(k in obj)) errors.push(`${at}: required ${k} is missing`);
    for (const [k, v] of Object.entries(obj)) {
      if (s.properties?.[k]) check(v, s.properties[k], `${at}.${k}`, errors);
      else if (s.additionalProperties === false) errors.push(`${at}: ${k} is not a property`);
    }
  }
}

describe('API-03 / API-08 the new routes in the OpenAPI document (static)', () => {
  it('API-03: every new route exists under /api/v1 with its documented operationId, bearer security and a summary', () => {
    for (const r of ROUTES) {
      const op = opOf(r);
      expect(op, `${r.method.toUpperCase()} ${r.path}`).toBeDefined();
      expect(op.operationId).toBe(r.op);
      expect(op.security, r.op).toEqual([{ bearerAuth: [] }]);
      expect(String(op.summary ?? '').length, r.op).toBeGreaterThan(5);
    }
    expect(new Set(ROUTES.map((r) => r.op)).size).toBe(ROUTES.length);
  });

  it('API-03: each route documents every status a caller can really receive', () => {
    const gaps: string[] = [];
    for (const r of ROUTES) {
      const documented = Object.keys(opOf(r).responses).map(Number);
      for (const s of r.statuses.filter((x) => !documented.includes(x)))
        gaps.push(`${r.op} (${r.method.toUpperCase()} ${r.path}) answers ${s}`);
    }
    expect(gaps, 'statuses the API answers and the document does not describe').toEqual([]);
  });

  it('API-08: list reads take limit, cursor, fields and include; single reads take fields and include; /me routes take propertyId', () => {
    for (const r of ROUTES) {
      const names = paramNames(opOf(r));
      if (r.kind === 'list')
        for (const n of ['limit', 'cursor', 'fields', 'include']) expect(names, `${r.op}: ${n}`).toContain(n);
      if (['read', 'statement', 'export-get'].includes(r.kind))
        for (const n of ['fields', 'include']) expect(names, `${r.op}: ${n}`).toContain(n);
      if (r.path.startsWith('/me/')) expect(names, `${r.op}: propertyId`).toContain('propertyid');
      if (r.kind === 'statement') for (const n of ['from', 'to']) expect(names, `${r.op}: ${n}`).toContain(n);
    }
  });

  it('ADR-0007: both statement-export POSTs document the Idempotency-Key header, required, and its 400 and 422 codes', () => {
    const gaps: string[] = [];
    for (const r of ROUTES.filter((x) => x.kind === 'export-post')) {
      const op = opOf(r);
      const header = (op.parameters ?? []).find((p: Body) => String(p.name).toLowerCase() === 'idempotency-key');
      if (!header) gaps.push(`${r.op} documents no Idempotency-Key header parameter`);
      else if (header.in !== 'header' || header.required !== true) gaps.push(`${r.op} documents the key as optional`);
      if (!String(op.responses['400'].description).includes('IDEMPOTENCY_KEY_REQUIRED'))
        gaps.push(`${r.op} 400 lacks IDEMPOTENCY_KEY_REQUIRED`);
      if (!String(op.responses['422'].description).includes('IDEMPOTENCY_KEY_REUSED'))
        gaps.push(`${r.op} 422 lacks IDEMPOTENCY_KEY_REUSED`);
    }
    expect(gaps).toEqual([]);
  });

  it('ADR-0008: no new route has a path, query or header parameter, or a body field, that carries a document number', () => {
    for (const r of ROUTES) {
      const op = opOf(r);
      for (const p of op.parameters ?? []) {
        expect(String(p.name), `${r.op} ${p.in}`).not.toMatch(/number|invoiceNo|receiptNo/i);
        if (p.in === 'path') expect(String(p.name)).toMatch(/Id$/);
      }
      if (op.requestBody) {
        const body = resolve(op.requestBody.content['application/json'].schema);
        expect(Object.keys(body.properties ?? {}).sort()).toEqual(['from', 'to']);
        expect(body.additionalProperties).toBe(false);
      }
    }
    for (const r of ROUTES.filter((x) => x.path.startsWith('/me/')))
      expect(paramNames(opOf(r)), `${r.op}`).not.toContain('number');
  });

  it('API-07 / ADR-0008: no new response schema exposes a storage key, bank detail or contact field', () => {
    const names = [
      'SignedLink',
      'Statement',
      'StatementLine',
      'StatementExport',
      'ConsumerInvoice',
      'ConsumerInvoiceList',
      'ConsumerAccountList',
    ];
    for (const n of names) {
      const text = JSON.stringify(doc.components.schemas[n]);
      expect(text, n).toBeDefined();
      expect(text, `${n} must not name a storage key`).not.toMatch(/pdfKey|pdf_key|storageKey|objectKey/i);
      expect(text, `${n} must not name bank or contact data`).not.toMatch(
        /accountNumber|ifsc|mobile|email|billTo|gstin/i,
      );
    }
    expect(Object.keys(doc.components.schemas.SignedLink!.properties!).sort()).toEqual(['expiresAt', 'url']);
    expect(Object.keys(doc.components.schemas.StatementExport!.properties!).sort()).toEqual(
      ['accountId', 'from', 'id', 'state', 'to', 'url', 'urlExpiresAt'].sort(),
    );
  });

  it('API-03: every success response and request body of a new route has an example that fits its schema; every error has the error envelope', () => {
    const errors: string[] = [];
    for (const r of ROUTES) {
      const op = opOf(r);
      for (const [status, res] of Object.entries<Body>(op.responses)) {
        const content = res.content?.['application/json'];
        if (!content) continue;
        // 401 and 426 are the shared responses of every route (401, 413, 426 carry no example anywhere in the document): the convention.
        if (!['401', '413', '426'].includes(status))
          expect(content.example ?? content.examples, `${r.op} ${status} has no example`).toBeDefined();
        if (/^2/.test(status)) check(content.example, content.schema, `${r.op} ${status}`, errors);
        else expect(content.schema.$ref, `${r.op} ${status}`).toBe('#/components/schemas/ErrorEnvelope');
      }
      if (op.requestBody) {
        const c = op.requestBody.content['application/json'];
        expect(c.example, `${r.op} request body example`).toBeDefined();
        check(c.example, c.schema, `${r.op} body`, errors);
      }
    }
    expect(errors).toEqual([]);
  });

  it('API-03: the OpenAPI examples for statement, export and consumer reads show UUID keys, never a document number', () => {
    const text = JSON.stringify(
      ROUTES.map(
        (r) =>
          opOf(r).responses['200']?.content?.['application/json']?.example ??
          opOf(r).responses['201']?.content?.['application/json']?.example,
      ),
    );
    // The real key is receivables/{tenantId}/{propertyId}/{invoices|statements}/{id}.pdf (I4.md Documents).
    for (const m of text.matchAll(/receivables\/([^"?]*)\.pdf/g))
      expect(m[1], 'the example link must have the real key shape').toMatch(
        /^[0-9a-f-]{36}\/[0-9a-f-]{36}\/(invoices|statements)\/[0-9a-f-]{36}$/,
      );
  });
});

/** Every answer must be documented; all misses are reported together, not only the first. */
function undocumented(calls: Array<[string, { status: number; body: Body }]>): void {
  const misses: string[] = [];
  for (const [op, res] of calls) {
    try {
      expectDocumented(op, res, `${op} -> ${res.status} ${res.body?.error?.code ?? ''}`);
    } catch {
      misses.push(`${op} -> ${res.status} ${res.body?.error?.code ?? ''}`);
    }
  }
  expect([...new Set(misses)], 'answers the OpenAPI document does not describe').toEqual([]);
}

describe('API-03 every status and stable code the API answers is documented (dynamic)', () => {
  let h: Harness;
  let a: TenantWorld;
  let b: TenantWorld;
  let staff: string;
  let P: PropertyFixture;
  let consumer: string;
  let otherTenant: string;
  let acct: string;
  let inv: string;
  let exportId: string;
  const HEADER = 'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary';

  beforeAll(async () => {
    h = await startHarness();
    const w = await buildWorld(h);
    a = w.alpha;
    b = w.beta;
    staff = await freshToken(h, a.admin);
    otherTenant = await freshToken(h, b.consumer);
    P = await makeProperty(h, staff, 'QA S7 Contract', { unitCodes: ['Z-1'] });
    inv = (await expectStatus(await postInvoice(h, staff, P.id, unitBody(P.units['Z-1']!, [LINE])), 201)).id as string;
    acct = (await accountOf(h, P.id, P.units['Z-1']!))!.id;
    const row = `Resident,+919800007301,,en,,Z-1,owner,2026-01-01,,yes`;
    expect(
      (await csvPost(h, `/properties/${P.id}/members/import?invite=true`, staff, [HEADER, row].join('\r\n') + '\r\n'))
        .status,
    ).toBe(200);
    await drainMemberInvitations(h);
    const accepted = await acceptInviteRaw(h, '+919800007301', { displayName: 'Resident' });
    consumer = await switchTo(h, accepted.body.accessToken as string, { tenantId: a.tenantId, propertyId: P.id });
  }, 600_000);
  afterAll(async () => {
    await h?.close();
  });

  const range = { from: '2026-04-01', to: '2026-04-30' };
  const q = () => ({ propertyId: P.id });
  const sq = { from: '2026-04-01', to: '2026-04-30' };

  it('API-03: staff routes (success, validation, unauthenticated, refused, not found, not rendered, key rules) are documented with their codes', async () => {
    const unknown = h.ids.next();
    const post = (body: unknown, key: string | undefined, token: string | null = staff, account = acct) =>
      h.req('post', `/properties/${P.id}/accounts/${account}/statement-exports`, {
        token,
        body,
        headers: key ? { 'Idempotency-Key': key } : {},
      });
    const key = newKey(h);
    const made = await post(range, key);
    exportId = made.body.id;
    const calls: Array<[string, { status: number; body: Body }]> = [
      ['getInvoicePdfLink', await h.get(`/properties/${P.id}/invoices/${inv}/pdf`, staff)], // 409 not rendered
      ['getInvoicePdfLink', await h.get(`/properties/${P.id}/invoices/not-a-uuid/pdf`, staff)],
      ['getInvoicePdfLink', await h.get(`/properties/${P.id}/invoices/${inv}/pdf`, null)],
      ['getInvoicePdfLink', await h.get(`/properties/${P.id}/invoices/${inv}/pdf`, consumer)],
      ['getInvoicePdfLink', await h.get(`/properties/${P.id}/invoices/${unknown}/pdf`, staff)],
      ['getStatement', await h.get(`/properties/${P.id}/accounts/${acct}/statement`, staff, sq)],
      [
        'getStatement',
        await h.get(`/properties/${P.id}/accounts/${acct}/statement`, staff, { from: sq.to, to: sq.from }),
      ],
      [
        'getStatement',
        await h.get(`/properties/${P.id}/accounts/${acct}/statement`, staff, { from: '2025-01-01', to: '2026-02-01' }),
      ],
      ['getStatement', await h.get(`/properties/${P.id}/accounts/${acct}/statement`, null, sq)],
      ['getStatement', await h.get(`/properties/${P.id}/accounts/${acct}/statement`, consumer, sq)],
      ['getStatement', await h.get(`/properties/${P.id}/accounts/${unknown}/statement`, staff, sq)],
      ['requestStatementExport', made],
      ['requestStatementExport', await post(range, undefined)],
      ['requestStatementExport', await post(range, 'short')],
      ['requestStatementExport', await post({ from: 'x', to: 'y' }, newKey(h))],
      ['requestStatementExport', await post({ from: range.from, to: '2026-04-29' }, key)],
      ['requestStatementExport', await post(range, newKey(h), null)],
      ['requestStatementExport', await post(range, newKey(h), consumer)],
      ['requestStatementExport', await post(range, newKey(h), staff, unknown)],
      ['getStatementExport', await h.get(`/properties/${P.id}/accounts/${acct}/statement-exports/${exportId}`, staff)],
      ['getStatementExport', await h.get(`/properties/${P.id}/accounts/${acct}/statement-exports/${unknown}`, staff)],
      ['getStatementExport', await h.get(`/properties/${P.id}/accounts/${acct}/statement-exports/zzz`, staff)],
      ['getStatementExport', await h.get(`/properties/${P.id}/accounts/${acct}/statement-exports/${exportId}`, null)],
      [
        'getStatementExport',
        await h.get(`/properties/${P.id}/accounts/${acct}/statement-exports/${exportId}`, consumer),
      ],
    ];
    const seen = new Set(calls.map(([, r]) => r.status));
    for (const s of [200, 201, 400, 401, 403, 404, 409, 422])
      expect(seen.has(s), `probe set did not produce ${s}`).toBe(true);
    undocumented(calls);
  });

  it('API-03: consumer routes (success, validation, unauthenticated, other tenant, not found, not rendered, key rules) are documented with their codes', async () => {
    const unknown = h.ids.next();
    const post = (body: unknown, key: string | undefined, token: string | null = consumer, account = acct) =>
      h.req('post', `/me/accounts/${account}/statement-exports?propertyId=${P.id}`, {
        token,
        body,
        headers: key ? { 'Idempotency-Key': key } : {},
      });
    const key = newKey(h);
    const made = await post(range, key);
    const calls: Array<[string, { status: number; body: Body }]> = [
      ['listMyAccounts', await h.get('/me/accounts', consumer, q())],
      ['listMyAccounts', await h.get('/me/accounts', consumer, { ...q(), number: 'x' })],
      ['listMyAccounts', await h.get('/me/accounts', null, q())],
      ['listMyAccounts', await h.get('/me/accounts', otherTenant, q())],
      ['listMyAccounts', await h.get('/me/accounts', consumer, { propertyId: unknown })],
      ['getMyAccount', await h.get(`/me/accounts/${acct}`, consumer, q())],
      ['getMyAccount', await h.get('/me/accounts/zzz', consumer, q())],
      ['getMyAccount', await h.get(`/me/accounts/${acct}`, null, q())],
      ['getMyAccount', await h.get(`/me/accounts/${acct}`, otherTenant, q())],
      ['getMyAccount', await h.get(`/me/accounts/${unknown}`, consumer, q())],
      ['listMyInvoices', await h.get('/me/invoices', consumer, q())],
      ['listMyInvoices', await h.get('/me/invoices', consumer, { ...q(), number: 'x' })],
      ['listMyInvoices', await h.get('/me/invoices', null, q())],
      ['listMyInvoices', await h.get('/me/invoices', otherTenant, q())],
      ['listMyInvoices', await h.get('/me/invoices', consumer, { propertyId: unknown })],
      ['getMyInvoice', await h.get(`/me/invoices/${inv}`, consumer, q())],
      ['getMyInvoice', await h.get('/me/invoices/zzz', consumer, q())],
      ['getMyInvoice', await h.get(`/me/invoices/${inv}`, null, q())],
      ['getMyInvoice', await h.get(`/me/invoices/${inv}`, otherTenant, q())],
      ['getMyInvoice', await h.get(`/me/invoices/${unknown}`, consumer, q())],
      ['getMyInvoicePdfLink', await h.get(`/me/invoices/${inv}/pdf`, consumer, q())],
      ['getMyInvoicePdfLink', await h.get('/me/invoices/zzz/pdf', consumer, q())],
      ['getMyInvoicePdfLink', await h.get(`/me/invoices/${inv}/pdf`, null, q())],
      ['getMyInvoicePdfLink', await h.get(`/me/invoices/${inv}/pdf`, otherTenant, q())],
      ['getMyStatement', await h.get(`/me/accounts/${acct}/statement`, consumer, { ...q(), ...sq })],
      ['getMyStatement', await h.get(`/me/accounts/${acct}/statement`, consumer, { ...q(), from: sq.to, to: sq.from })],
      ['getMyStatement', await h.get(`/me/accounts/${acct}/statement`, null, { ...q(), ...sq })],
      ['getMyStatement', await h.get(`/me/accounts/${acct}/statement`, otherTenant, { ...q(), ...sq })],
      ['requestMyStatementExport', made],
      ['requestMyStatementExport', await post(range, undefined)],
      ['requestMyStatementExport', await post(range, 'short')],
      ['requestMyStatementExport', await post({ from: 'x', to: 'y' }, newKey(h))],
      ['requestMyStatementExport', await post({ from: range.from, to: '2026-04-29' }, key)],
      ['requestMyStatementExport', await post(range, newKey(h), null)],
      ['requestMyStatementExport', await post(range, newKey(h), otherTenant)],
      ['getMyStatementExport', await h.get(`/me/accounts/${acct}/statement-exports/${made.body.id}`, consumer, q())],
      ['getMyStatementExport', await h.get(`/me/accounts/${acct}/statement-exports/${unknown}`, consumer, q())],
      ['getMyStatementExport', await h.get(`/me/accounts/${acct}/statement-exports/zzz`, consumer, q())],
      ['getMyStatementExport', await h.get(`/me/accounts/${acct}/statement-exports/${made.body.id}`, null, q())],
      ['getMyStatementExport', await h.get(`/me/accounts/${acct}/statement-exports/${made.body.id}`, otherTenant, q())],
    ];
    undocumented(calls);
  });
});
