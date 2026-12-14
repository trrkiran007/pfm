import {
  InvoiceDocumentService,
  RECEIPT_RENDERED,
  ReceiptDocumentService,
  ReceivablesNotifier,
  type DocumentTemplateContent,
  type InvoiceDocumentSnapshot,
  type ReceiptPdfRenderer,
} from '@propsquare/application-receivables';
import { PublicReceiptVerificationView } from '@propsquare/contracts';
import {
  FakeReceivablesObjectStore,
  PgReceiptTokenRenderReader,
  ReceiptTokenVault,
} from '@propsquare/infrastructure-receivables';
import type { NotificationRequest } from '@propsquare/application-kernel';
import { createLogger, startInMemoryTelemetry, type CapturedSpan } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drainMemberInvitations } from './support/consumers';
import { uowOf } from './support/e2e-worker';
import { recordingRequests } from './support/notice-requests';
import { startHarness, type Harness } from './support/harness';
import { todayIst } from './support/receivables-invariants';
import { expectDocumented } from './support/receivables-qa-s3';
import { BANK, LINE, newGstin, newKey, postInvoice, sql, unitBody } from './support/receivables-s2';
import { accountOf, denialRows } from './support/receivables-s3';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import { acceptInviteRaw, buildWorld, freshToken, switchTo, type TenantWorld, type World } from './support/world';
import { freshRateWindow } from './support/rate-window';

/**
 * I5 slice 6 fix over HTTP and PostgreSQL (RCT-01, RCT-03 to RCT-06, RCT-08, OQ-108, OQ-159, OQ-160, OQ-161, BR-ACC-01, NFR-07,
 * NFR-08; ADR-0008 Addenda A2 and B): the public verification by POST body under the tenant the token carries (200 for a printed
 * token, the same bare 404 for anything else, per-source limits on fresh buckets), nothing of the token in any access or other
 * log line, span attribute or process output, and the contract-tester gaps B1 to B9. The worker's render and delivery are driven
 * with the use cases the worker composes, over the harness database. Synthetic data only.
 */
const telemetry = startInMemoryTelemetry();
const logLines: string[] = [];
const logger = createLogger({
  service: 'propsquare-api',
  version: '0.0.0-test',
  level: 'debug',
  destination: { write: (line: string) => void logLines.push(line) },
});

/** The domain document the renderer prints (apps/api does not declare the domain package; no package change). */
type ReceiptDocument = Parameters<ReceiptPdfRenderer['renderReceipt']>[0];

let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;
let admin: string;
let P: string;
const units: Record<string, string> = {};
const vault = new ReceiptTokenVault(Buffer.alloc(32, 11));
const PDF = new Uint8Array(Buffer.from('%PDF-1.4\n% slice 6 fix\n%%EOF\n', 'latin1'));
const T = (p = P) => `/properties/${p}/document-template`;
const today = () => todayIst(h);
const printed: { document: ReceiptDocument; template: DocumentTemplateContent | null }[] = [];
const renderLogs: Record<string, unknown>[] = [];
let ipSeq = 0;
/** Every test speaks from a source address of its own, so a per-source bucket starts fresh (B1). */
const freshSource = () => `198.51.100.${++ipSeq}`;
/** OQ-160: the token is the fragment of the printed link. */
const tokenOf = (d: ReceiptDocument) => d.verification!.link.split('#')[1]!;

function renderer() {
  const s = h.built.services;
  return new ReceiptDocumentService({
    uow: uowOf(h),
    objects: new FakeReceivablesObjectStore(h.clock),
    renderer: {
      renderReceipt: async (document, template) => {
        printed.push({ document, template });
        return PDF;
      },
    },
    clock: h.clock,
    ids: h.ids,
    tokens: new PgReceiptTokenRenderReader(h.built.pool, vault),
    sources: {
      property: async (t, p) => {
        const brief = (await s.tenancyQueries.getProperties(t, [p]))[0];
        return brief
          ? { name: brief.name, timezone: brief.timezone, addressLines: [brief.address?.line1 ?? ''] }
          : null;
      },
      units: async (t, p, ids) =>
        (await s.registryQueries.getUnitFacts(t, p, [...ids])).map((u) => ({ id: u.id, code: u.code })),
      members: async (t, p, ids) =>
        (await s.residencyQueries.getMembers(t, p, [...ids])).map((m) => ({
          id: m.id,
          name: m.name,
          status: m.status,
        })),
      primaryOccupants: (t, p, ids, asOf) => s.residencyQueries.getPrimaryOccupants(t, p, [...ids], asOf),
      collectorNames: async () => new Map(),
    },
    webBaseUrl: 'https://app.example.test',
    log: (line) => renderLogs.push(line),
  });
}

const delivered = new Set<string>();
/** Renders each undelivered receipt event of the property in outbox order (the render queue's work). */
async function renderAll(p = P): Promise<string[]> {
  const rows = await sql<{
    id: string;
    tenant_id: string;
    property_id: string;
    type: string;
    payload: { receiptId: string };
  }>(
    h,
    `SELECT id, tenant_id, property_id, type, payload FROM receivables.outbox_event
      WHERE property_id = $1 AND type IN ('receivables.receipt.issued.v1', 'receivables.receipt.cancelled.v1')
      ORDER BY occurred_at, id`,
    [p],
  );
  const svc = renderer();
  const out: string[] = [];
  for (const r of rows) {
    if (delivered.has(r.id)) continue;
    delivered.add(r.id);
    const input = { tenantId: r.tenant_id, propertyId: r.property_id, receiptId: r.payload.receiptId, eventId: r.id };
    out.push(r.type.endsWith('issued.v1') ? await svc.renderIssued(input) : await svc.renderCancelled(input));
  }
  return out;
}

const latestOf = (receiptId: string) => printed.filter((p) => p.document.receiptId === receiptId).at(-1)!;

async function paidCash(code: string, amountMinor = 118_000) {
  expect((await postInvoice(h, admin, P, unitBody(units[code]!, [LINE]))).status).toBe(201);
  const account = (await accountOf(h, P, units[code]!))!.id;
  const res = await h.req('post', `/properties/${P}/payments/offline`, {
    token: a.accountant.accessToken,
    body: { accountId: account, mode: 'cash', amountMinor, paymentDate: today() },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { paymentId: res.body.id as string, receiptId: res.body.receipt.id as string, account };
}

async function reverse(paymentId: string) {
  const asked = await h.req('post', `/properties/${P}/payments/${paymentId}/reversal-requests`, {
    token: a.accountant.accessToken,
    body: { reason: 'Entered twice' },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(asked.status, JSON.stringify(asked.body)).toBe(201);
  const q = (asked.body.reversalRequests as { id: string; state: string; version: number }[]).find(
    (r) => r.state === 'pending',
  )!;
  const done = await h.req('post', `/properties/${P}/payments/${paymentId}/reversal-requests/${q.id}/approve`, {
    token: a.pm.accessToken,
    body: { version: q.version },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(done.status, JSON.stringify(done.body)).toBe(200);
}

const verify = (body: unknown, source = freshSource(), headers: Record<string, string> = {}) =>
  h.req('post', '/public/receipts/verifications', { body, headers: { 'x-forwarded-for': source, ...headers } });

async function consumerFor(mobile: string, unitCode: string, name: string): Promise<string> {
  const header = 'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary';
  const csv = [header, `${name},${mobile},,en,,${unitCode},owner,2026-01-01,,yes`].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/members/import?invite=true`, admin, csv)).status).toBe(200);
  await drainMemberInvitations(h);
  const accepted = await acceptInviteRaw(h, mobile, { displayName: name });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  return switchTo(h, accepted.body.accessToken as string, { tenantId: a.tenantId, propertyId: P });
}

beforeAll(async () => {
  h = await startHarness({ trustProxy: 1, logger });
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  admin = await freshToken(h, a.admin);
  P = a.p1;
  await setLevels(h, P, admin);
  await node(h, P, admin, { name: 'Tower F' });
  await unitType(h, P, admin, 'Flat', 'flat');
  const codes = Array.from({ length: 12 }, (_, i) => `F-${i + 1}`);
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...codes.map((c) => `${c},Flat,Tower F,,,,vacant`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/units/import`, admin, csv)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${P}/units`, admin)) units[u.code as string] = u.id as string;
  await expectStatus(
    await h.req('post', `/properties/${P}/collecting-entities`, {
      token: admin,
      body: { legalName: 'Slice Six Fix Trust', taxRegistration: newGstin(), bank: BANK },
      headers: { 'Idempotency-Key': newKey(h) },
    }),
    201,
  );
}, 600_000);

afterAll(async () => {
  await h?.close();
  await telemetry.stop();
});

describe('RCT-08 / OQ-159 / OQ-160 the public verification over HTTP and PostgreSQL', () => {
  it('B2 / OQ-159: fail closed until the receipt is rendered (no stored facts), then 200 with exactly the five fields of the printed token', async () => {
    const { receiptId } = await paidCash('F-1');
    // The token exists from issue (the renderer alone can read it); before the first render the answer is the bare 404.
    const early = await new PgReceiptTokenRenderReader(h.built.pool, vault).tokenForRender(
      { tenantId: a.tenantId, propertyId: P },
      receiptId,
    );
    expect(early).toHaveLength(44);
    const before = await verify({ token: early });
    expect([before.status, before.body.error.code, before.body.error.details]).toEqual([404, 'NOT_FOUND', []]);
    expect(await renderAll()).toContain('rendered');
    const token = tokenOf(latestOf(receiptId).document);
    expect(token).toBe(early);
    const res = await verify({ token });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expectDocumented('verifyReceipt', res, 'valid');
    expect(PublicReceiptVerificationView.strict().safeParse(res.body).success).toBe(true);
    expect(res.body).toEqual({
      number: latestOf(receiptId).document.number,
      date: today(),
      amount: { minor: 118_000, currency: 'INR' },
      propertyName: latestOf(receiptId).document.propertyName,
      status: 'VALID',
    });
  });

  it('B3 / RCT-06: after a reversal the same token answers CANCELLED and the cancelled copy lists what it settled when issued', async () => {
    const { paymentId, receiptId } = await paidCash('F-2', 50_000);
    await renderAll();
    const token = tokenOf(latestOf(receiptId).document);
    const issued = latestOf(receiptId).document;
    await reverse(paymentId);
    expect(await renderAll()).toContain('rendered');
    const res = await verify({ token });
    expect([res.status, res.body.status]).toEqual([200, 'CANCELLED']);
    const cancelled = latestOf(receiptId).document;
    expect(cancelled).toMatchObject({ watermark: 'Cancelled', settledTitle: 'Invoices settled when issued' });
    expect(cancelled.settled).toEqual(issued.settled);
    expect(cancelled.settled.length).toBeGreaterThan(0);
  });

  it('B3 / B5 / BR-PAY-05: a cheque receipt answers SUBJECT_TO_REALISATION and prints "On realisation"; after clearing it is re-rendered and answers VALID', async () => {
    expect((await postInvoice(h, admin, P, unitBody(units['F-3']!, [LINE]))).status).toBe(201);
    const account = (await accountOf(h, P, units['F-3']!))!.id;
    const chq = await h.req('post', `/properties/${P}/payments/offline`, {
      token: a.accountant.accessToken,
      body: {
        accountId: account,
        mode: 'cheque',
        amountMinor: 118_000,
        paymentDate: today(),
        bankName: 'Synthetic Bank',
        chequeNumber: '771122',
        chequeDate: today(),
      },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(chq.status, JSON.stringify(chq.body)).toBe(201);
    const receiptId = chq.body.receipt.id as string;
    await renderAll();
    const provisional = latestOf(receiptId).document;
    expect(provisional).toMatchObject({ watermark: 'Subject to Realisation', advanceAfter: null });
    if (provisional.settled.length === 0) expect(provisional.settledEmptyText).toBe('On realisation');
    const token = tokenOf(provisional);
    expect((await verify({ token })).body.status).toBe('SUBJECT_TO_REALISATION');
    let version = chq.body.version as number;
    for (const status of ['deposited', 'cleared']) {
      const r = await h.req('post', `/properties/${P}/payments/${chq.body.id}/cheque-status`, {
        token: a.accountant.accessToken,
        body: { version, status, date: today() },
        headers: { 'Idempotency-Key': newKey(h) },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      version = r.body.version as number;
    }
    expect(await renderAll()).toContain('rendered');
    const cleared = latestOf(receiptId).document;
    expect(cleared.watermark).toBeNull();
    expect(tokenOf(cleared)).toBe(token);
    expect((await verify({ token })).body.status).toBe('VALID');
    const [doc] = await sql<{ v: number }>(
      h,
      `SELECT rendered_receipt_version AS v FROM receivables.receipt_document WHERE receipt_id = $1`,
      [receiptId],
    );
    expect(doc!.v).toBe(2);
  });

  it('B1 / NFR-07: per source on a fresh bucket: 30 answers, then 429 for that source only; a fresh source still gets its 404', async () => {
    const unknown = 'AQ' + 'ZZZZEfGhIjKlMnOpQrSt_-AbCdEfGhIjKlMnOpQrSt'.slice(0, 42);
    const source = freshSource();
    const statuses: number[] = [];
    await freshRateWindow();
    for (let i = 0; i < 30; i += 1) statuses.push((await verify({ token: unknown }, source)).status);
    expect(statuses.every((s) => s === 404)).toBe(true);
    const limited = await verify({ token: unknown }, source);
    expect([limited.status, limited.body.error.code]).toEqual([429, 'RATE_LIMITED']);
    expectDocumented('verifyReceipt', limited, '429');
    expect((await verify({ token: unknown }, freshSource())).status).toBe(404);
    // Over the limit even a malformed body is 429: the source is counted before the body is read.
    expect(
      (await h.req('post', '/public/receipts/verifications', { headers: { 'x-forwarded-for': source } })).status,
    ).toBe(429);
  });

  it('F4: a body that is not JSON, of the wrong shape, too large or of another type is the same bare 404 (never 400 or 413)', async () => {
    const raw = (body: string, type: string) =>
      h
        .req('post', '/public/receipts/verifications', { headers: { 'x-forwarded-for': freshSource() } })
        .set('content-type', type)
        .send(body);
    const answers = [
      await raw('{"token": ', 'application/json'),
      await raw('not json at all', 'application/json'),
      await raw('[]', 'application/json'),
      await raw('', 'application/json'),
      await raw('{"token": 42}', 'application/json'),
      await raw('{"token": "x", "tenantId": "y"}', 'application/json'),
      await raw(JSON.stringify({ token: 'A'.repeat(6000) }), 'application/json'),
      await raw('token=abc', 'application/x-www-form-urlencoded'),
      await raw('abc', 'text/plain'),
      await verify({ token: null }),
      await verify({}),
    ];
    for (const res of answers) {
      expect(res.status, JSON.stringify(res.body)).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(res.body.error.details).toEqual([]);
      expect(Object.keys(res.body.error).sort()).toEqual(['code', 'details', 'message', 'requestId']);
    }
  });

  it('OQ-160 / CLAUDE.md section 10: no access or other log line, span attribute or process output on the path carries the token', async () => {
    const { receiptId } = await paidCash('F-4', 21_000);
    await renderAll();
    const token = tokenOf(latestOf(receiptId).document);
    const captured: string[] = [];
    const ow = process.stdout.write.bind(process.stdout);
    const ew = process.stderr.write.bind(process.stderr);
    const tap =
      (orig: typeof ow) =>
      (chunk: unknown, ...rest: unknown[]): boolean => {
        captured.push(String(chunk));
        return (orig as (...x: unknown[]) => boolean)(chunk, ...rest);
      };
    (process.stdout as unknown as { write: unknown }).write = tap(ow);
    (process.stderr as unknown as { write: unknown }).write = tap(ew);
    const linesBefore = logLines.length;
    try {
      expect((await verify({ token })).status).toBe(200);
      // A15 (R50, OQ-431): the tampered last character always differs from the original (a token ending in B was not tampered).
      expect((await verify({ token: `${token.slice(0, 43)}${token.endsWith('B') ? 'C' : 'B'}` })).status).toBe(404);
    } finally {
      (process.stdout as unknown as { write: unknown }).write = ow;
      (process.stderr as unknown as { write: unknown }).write = ew;
    }
    const lines = logLines.slice(linesBefore);
    // The access log line of the route is written, and names the route without the token.
    expect(lines.some((l) => l.includes('/api/v1/public/receipts/verifications'))).toBe(true);
    const spans: CapturedSpan[] = telemetry.spans();
    expect(spans.some((s) => JSON.stringify(s.attributes).includes('/public/receipts/verifications'))).toBe(true);
    for (const text of [lines.join('\n'), JSON.stringify(spans), captured.join('')]) {
      expect(text).not.toContain(token);
      expect(text).not.toContain(token.slice(2, 30));
    }
  });
});

describe('B4 / BR-ACC-01 same-tenant other-property staff is 404 with one denial row per attempt', () => {
  it('B4: the template routes, the instrument link and the receipt PDF named by the manager of another property of the tenant', async () => {
    const { paymentId, receiptId } = await paidCash('F-5', 30_000);
    await renderAll();
    const pm2 = a.pm2.accessToken;
    const beforeT = Number((await denialRows(h, P))[0]!.n);
    expect((await h.get(T(), pm2)).status).toBe(404);
    expect(
      (await h.put(T(), pm2, { version: 0, footerText: null, logoImageId: null, signatureImageId: null })).status,
    ).toBe(404);
    expect(
      (
        await h.req('post', `${T()}/image-uploads`, {
          token: pm2,
          body: { purpose: 'logo', contentType: 'image/png' },
          headers: { 'Idempotency-Key': newKey(h) },
        })
      ).status,
    ).toBe(404);
    expect(Number((await denialRows(h, P))[0]!.n) - beforeT).toBe(3);
    const beforeI = Number((await denialRows(h, paymentId))[0]!.n);
    expect((await h.get(`/properties/${P}/payments/${paymentId}/instrument`, pm2)).status).toBe(404);
    expect(Number((await denialRows(h, paymentId))[0]!.n) - beforeI).toBe(1);
    const beforeR = Number((await denialRows(h, receiptId))[0]!.n);
    expect((await h.get(`/properties/${P}/receipts/${receiptId}/pdf`, pm2)).status).toBe(404);
    expect(Number((await denialRows(h, receiptId))[0]!.n) - beforeR).toBe(1);
  });
});

describe('B6 / RCT-04 / OQ-100 an invoice prints the template version in force when it was posted, through the real flow', () => {
  it('B6: a change after posting never reaches the invoice, on its first render or its re-render after cancellation', async () => {
    const shots: InvoiceDocumentSnapshot[] = [];
    const inv = new InvoiceDocumentService({
      uow: uowOf(h),
      objects: new FakeReceivablesObjectStore(h.clock),
      renderer: { renderInvoice: async (s) => (shots.push(s), PDF) },
      clock: h.clock,
      ids: h.ids,
    });
    h.clock.advanceMs(2_000);
    const v0 = (await h.get(T(), admin)).body.version as number;
    const put = (version: number, footerText: string) =>
      h.put(T(), admin, { version, footerText, logoImageId: null, signatureImageId: null });
    expect((await put(v0, 'Fix invoice footer A')).status).toBe(200);
    h.clock.advanceMs(2_000);
    const posted = await postInvoice(h, admin, P, unitBody(units['F-6']!, [LINE]));
    expect(posted.status).toBe(201);
    const invoiceId = posted.body.id as string;
    h.clock.advanceMs(2_000);
    expect((await put(v0 + 1, 'Fix invoice footer B')).status).toBe(200);
    const [ev] = await sql<{ id: string }>(
      h,
      `SELECT id FROM receivables.outbox_event WHERE aggregate_id = $1 AND type = 'receivables.invoice.posted.v1'`,
      [invoiceId],
    );
    expect(await inv.renderPosted({ tenantId: a.tenantId, propertyId: P, invoiceId, eventId: ev!.id })).toBe(
      'rendered',
    );
    h.clock.advanceMs(2_000);
    expect((await put(v0 + 2, 'Fix invoice footer C')).status).toBe(200);
    const cur = await h.get(`/properties/${P}/invoices/${invoiceId}`, admin);
    const cancel = await h.req('post', `/properties/${P}/invoices/${invoiceId}/cancel`, {
      token: admin,
      body: { reason: 'Fix probe', version: cur.body.version },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
    const [evc] = await sql<{ id: string }>(
      h,
      `SELECT id FROM receivables.outbox_event WHERE aggregate_id = $1 AND type = 'receivables.invoice.cancelled.v1'`,
      [invoiceId],
    );
    expect(await inv.renderCancelled({ tenantId: a.tenantId, propertyId: P, invoiceId, eventId: evc!.id })).toBe(
      'rendered',
    );
    expect(shots.map((s) => [s.template?.version ?? null, s.template?.footerText ?? null])).toEqual([
      [v0 + 1, 'Fix invoice footer A'],
      [v0 + 1, 'Fix invoice footer A'],
    ]);
    const [rec] = await sql<{ v: number }>(
      h,
      `SELECT document_template_version AS v FROM receivables.invoice WHERE id = $1`,
      [invoiceId],
    );
    expect(rec!.v).toBe(v0 + 1);
  });
});

describe('B7 / RCT-04 / API-07 template images over HTTP: refusals, the upload key and the limits', () => {
  const upload = (token: string, body: unknown, key: string | null = newKey(h)) =>
    h.req('post', `${T()}/image-uploads`, { token, body, headers: key ? { 'Idempotency-Key': key } : {} });
  const current = async () => (await h.get(T(), admin)).body.version as number;
  const named = async (imageId: string) =>
    h.put(T(), admin, { version: await current(), footerText: null, logoImageId: imageId, signatureImageId: null });
  const keyOf = (imageId: string) => `receivables/${a.tenantId}/${P}/templates/${imageId}`;

  it('B7: a stored object of the wrong type, of another type than requested, empty, unknown, or another tenant’s upload is refused (400)', async () => {
    const svg = await upload(admin, { purpose: 'logo', contentType: 'image/png' });
    h.uploads.stored(keyOf(svg.body.imageId), { contentType: 'image/svg+xml', sizeBytes: 100 });
    const mismatch = await upload(admin, { purpose: 'logo', contentType: 'image/jpeg' });
    h.uploads.stored(keyOf(mismatch.body.imageId), { contentType: 'image/png', sizeBytes: 100 });
    const empty = await upload(admin, { purpose: 'logo', contentType: 'image/png' });
    h.uploads.stored(keyOf(empty.body.imageId), { contentType: 'image/png', sizeBytes: 0 });
    const bAdmin = await freshToken(h, b.admin);
    const theirs = await h.req('post', `/properties/${b.p1}/document-template/image-uploads`, {
      token: bAdmin,
      body: { purpose: 'logo', contentType: 'image/png' },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(theirs.status).toBe(201);
    h.uploads.stored(`receivables/${b.tenantId}/${b.p1}/templates/${theirs.body.imageId}`, {
      contentType: 'image/png',
      sizeBytes: 100,
    });
    for (const id of [svg.body.imageId, mismatch.body.imageId, empty.body.imageId, h.ids.next(), theirs.body.imageId]) {
      const res = await named(id as string);
      expect(res.status, id as string).toBe(400);
      expectDocumented('putDocumentTemplate', res, 'refused image');
      expect(JSON.stringify(res.body)).not.toContain('receivables/');
    }
  });

  it('B7 / ADR-0007: a malformed key is 400; a replay returns the same image freshly signed; the same key of another user is that user’s own', async () => {
    const bad = await upload(admin, { purpose: 'logo', contentType: 'image/png' }, 'bad key with spaces');
    expect(bad.status).toBe(400);
    const key = newKey(h);
    const first = await upload(a.accountant.accessToken, { purpose: 'signature', contentType: 'image/png' }, key);
    h.clock.advanceMs(1_000);
    const again = await upload(a.accountant.accessToken, { purpose: 'signature', contentType: 'image/png' }, key);
    expect([first.status, again.status, again.body.imageId]).toEqual([201, 201, first.body.imageId]);
    expect(again.body.expiresAt).not.toBe(first.body.expiresAt);
    const other = await upload(admin, { purpose: 'signature', contentType: 'image/png' }, key);
    expect(other.status).toBe(201);
    expect(other.body.imageId).not.toBe(first.body.imageId);
  });

  it('B7 / NFR-07: uploads are limited per user (30 an hour, 429 after); a stored image is accepted and frozen once named (m2)', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 31; i += 1)
      statuses.push((await upload(a.accountant.accessToken, { purpose: 'logo', contentType: 'image/png' })).status);
    expect(statuses.at(-1)).toBe(429);
    const limited = await upload(a.accountant.accessToken, { purpose: 'logo', contentType: 'image/png' });
    expect(limited.body.error.code).toBe('RATE_LIMITED');
    expectDocumented('requestDocumentTemplateImageUpload', limited, '429');
    const ok = await upload(admin, { purpose: 'logo', contentType: 'image/png' });
    h.uploads.stored(keyOf(ok.body.imageId), { contentType: 'image/png', sizeBytes: 2048 });
    const saved = await named(ok.body.imageId as string);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const [row] = await sql<{ sha: string; size: number }>(
      h,
      `SELECT logo_sha256 AS sha, logo_size_bytes AS size FROM receivables.document_template
        WHERE property_id = $1 ORDER BY template_version DESC LIMIT 1`,
      [P],
    );
    expect(row!.sha).toMatch(/^[0-9a-f]{64}$/);
    expect(row!.size).toBe(2048);
  });
});

describe('B8 / B9 delivery and process output', () => {
  // A15 (I7 slice 3, ADR-0018 M4 / OQ-342): the plan's channels are no longer filtered by the notifier; it writes one request
  // with no channel and records `sent`; Communications intake skips a channel the plan does not enable (worker pipeline suite).
  it('B8 / OQ-108 / OQ-342: a plan with only WhatsApp still gets one notice request over PostgreSQL (intake decides the channel); a replay is a duplicate', async () => {
    await consumerFor('+919800000991', 'F-8', 'Fix Six Resident');
    const { receiptId } = await paidCash('F-8', 33_000);
    await renderAll();
    const [e] = await sql<{ id: string; tenant_id: string; property_id: string; payload: Record<string, unknown> }>(
      h,
      `SELECT id, tenant_id, property_id, payload FROM receivables.outbox_event WHERE aggregate_id = $1 AND type = $2`,
      [receiptId, RECEIPT_RENDERED],
    );
    const requests: NotificationRequest[] = [];
    const notifier = new ReceivablesNotifier({ uow: recordingRequests(uowOf(h), (r) => requests.push(r)) });
    const input = { eventId: e!.id, tenantId: e!.tenant_id, propertyId: e!.property_id, payload: e!.payload as never };
    expect(await notifier.handleReceiptRendered(input)).toBe('sent');
    expect(await notifier.handleReceiptRendered(input)).toBe('duplicate');
    expect(requests.map((r) => [r.templateKey, r.channel ?? null])).toEqual([['receivables.receipt.issued', null]]);
    const [doc] = await sql<{ outcome: string; v: number }>(
      h,
      `SELECT delivery_outcome AS outcome, delivered_receipt_version AS v FROM receivables.receipt_document WHERE receipt_id = $1`,
      [receiptId],
    );
    expect(doc).toEqual({ outcome: 'sent', v: 1 });
  });

  it('B9 / CLAUDE.md section 10: rendering, notifying and verifying print no token, name, number or object key to the process output or the logs', async () => {
    const resident = 'Fix Six Payer';
    await consumerFor('+919800000992', 'F-9', resident);
    const { receiptId } = await paidCash('F-9', 34_000);
    const captured: string[] = [];
    const ow = process.stdout.write.bind(process.stdout);
    const ew = process.stderr.write.bind(process.stderr);
    const tap =
      (orig: typeof ow) =>
      (chunk: unknown, ...rest: unknown[]): boolean => {
        captured.push(String(chunk));
        return (orig as (...x: unknown[]) => boolean)(chunk, ...rest);
      };
    (process.stdout as unknown as { write: unknown }).write = tap(ow);
    (process.stderr as unknown as { write: unknown }).write = tap(ew);
    const linesBefore = logLines.length;
    const renderLogsBefore = renderLogs.length;
    let token = '';
    try {
      await renderAll();
      token = tokenOf(latestOf(receiptId).document);
      const [e] = await sql<{ id: string; tenant_id: string; property_id: string; payload: Record<string, unknown> }>(
        h,
        `SELECT id, tenant_id, property_id, payload FROM receivables.outbox_event WHERE aggregate_id = $1 AND type = $2`,
        [receiptId, RECEIPT_RENDERED],
      );
      await new ReceivablesNotifier({ uow: uowOf(h) }).handleReceiptRendered({
        eventId: e!.id,
        tenantId: e!.tenant_id,
        propertyId: e!.property_id,
        payload: e!.payload as never,
      });
      expect((await verify({ token })).status).toBe(200);
    } finally {
      (process.stdout as unknown as { write: unknown }).write = ow;
      (process.stderr as unknown as { write: unknown }).write = ew;
    }
    const doc = latestOf(receiptId).document;
    const [stored] = await sql<{ pdf_key: string }>(
      h,
      `SELECT pdf_key FROM receivables.receipt_document WHERE receipt_id = $1`,
      [receiptId],
    );
    const text = [
      captured.join(''),
      logLines.slice(linesBefore).join('\n'),
      JSON.stringify(renderLogs.slice(renderLogsBefore)),
    ].join('\n');
    for (const needle of [token, resident, doc.number, stored!.pdf_key, 'verify/receipts'])
      expect(text, needle).not.toContain(needle);
  });
});
