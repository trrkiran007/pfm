import {
  RECEIPT_RENDERED,
  ReceiptDocumentService,
  ReceivablesNotifier,
  type ReceiptRenderOutcome,
} from '@propsquare/application-receivables';
import { PublicReceiptVerificationView, RECEIPT_DOCUMENT_EVENT_SCHEMAS } from '@propsquare/contracts';
import {
  FakeReceivablesObjectStore,
  PgReceiptTokenRenderReader,
  ReceiptTokenVault,
} from '@propsquare/infrastructure-receivables';
import type { NotificationRequest } from '@propsquare/application-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drainMemberInvitations } from './support/consumers';
import { uowOf } from './support/e2e-worker';
import { recordingRequests } from './support/notice-requests';
import { MIN_CLIENT_VERSION, startHarness, type Harness } from './support/harness';
import { todayIst } from './support/receivables-invariants';
import { expectDocumented } from './support/receivables-qa-s3';
import { BANK, LINE, newGstin, newKey, postInvoice, sql, unitBody } from './support/receivables-s2';
import { accountOf, denialRows } from './support/receivables-s3';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import { acceptInviteRaw, buildWorld, freshToken, switchTo, type TenantWorld, type World } from './support/world';
import { freshRateWindow } from './support/rate-window';

/**
 * I5 slice 6 over HTTP (RCT-01, RCT-03 to RCT-06, RCT-08, OQ-98, OQ-100, OQ-108, OQ-120, BR-ACC-01, BR-ACC-02, API-05, API-07,
 * NFR-07, NFR-08; ADR-0007, ADR-0008 A2): the document template and its keyed image upload, the staff and /me receipt PDF links
 * (409 pdf_not_rendered until the worker renders; the worker's render and delivery are driven here with the application use
 * cases the worker composes, over the harness database), the staff instrument link, and the public verification route. Every
 * route: happy path, validation, permission per role, tenant and property isolation (404 with one denial row per attempt),
 * idempotency where keyed and stale version. Synthetic data only.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;
let admin: string;
let P: string;
const units: Record<string, string> = {};
const vault = new ReceiptTokenVault(Buffer.alloc(32, 11));
const objects = () => new FakeReceivablesObjectStore(h.clock);
const PDF = new Uint8Array(Buffer.from('%PDF-1.4\n% slice 6\n%%EOF\n', 'latin1'));
const T = (p = P) => `/properties/${p}/document-template`;
const today = () => todayIst(h);
const logs: Record<string, unknown>[] = [];
const printed: Record<string, unknown>[] = [];

function renderer(store = objects()) {
  const s = h.built.services;
  return new ReceiptDocumentService({
    uow: uowOf(h),
    objects: store,
    renderer: {
      renderReceipt: async (document) => {
        printed.push(document as unknown as Record<string, unknown>);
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
    log: (line) => logs.push(line),
  });
}

/** Renders every receipt of the property named by an undelivered receipt event (the render queue's work). */
async function renderAll(p = P): Promise<ReceiptRenderOutcome[]> {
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
  const out: ReceiptRenderOutcome[] = [];
  for (const r of rows) {
    const input = { tenantId: r.tenant_id, propertyId: r.property_id, receiptId: r.payload.receiptId, eventId: r.id };
    out.push(r.type.endsWith('issued.v1') ? await svc.renderIssued(input) : await svc.renderCancelled(input));
  }
  return out;
}

async function consumerFor(mobile: string, unitCode: string, name: string): Promise<string> {
  const header = 'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary';
  const csv = [header, `${name},${mobile},,en,,${unitCode},owner,2026-01-01,,yes`].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/members/import?invite=true`, admin, csv)).status).toBe(200);
  await drainMemberInvitations(h);
  const accepted = await acceptInviteRaw(h, mobile, { displayName: name });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  return switchTo(h, accepted.body.accessToken as string, { tenantId: a.tenantId, propertyId: P });
}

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

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  admin = await freshToken(h, a.admin);
  P = a.p1;
  await setLevels(h, P, admin);
  await node(h, P, admin, { name: 'Tower D' });
  await unitType(h, P, admin, 'Flat', 'flat');
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...['D-1', 'D-2', 'D-3', 'D-4'].map((c) => `${c},Flat,Tower D,,,,vacant`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/units/import`, admin, csv)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${P}/units`, admin)) units[u.code as string] = u.id as string;
  await expectStatus(
    await h.req('post', `/properties/${P}/collecting-entities`, {
      token: admin,
      body: { legalName: 'Slice Six Documents Trust', taxRegistration: newGstin(), bank: BANK },
      headers: { 'Idempotency-Key': newKey(h) },
    }),
    201,
  );
}, 600_000);

afterAll(async () => {
  await h?.close();
});

describe('RCT-04 / OQ-100 the document template over HTTP', () => {
  const upload = (token: string, body: unknown, key: string | null = newKey(h), p = P) =>
    h.req('post', `${T(p)}/image-uploads`, { token, body, headers: key ? { 'Idempotency-Key': key } : {} });

  it('RCT-04: version 0 until the first change; the administrator uploads a logo and saves; every change is a new version; stale is 409', async () => {
    const empty = await h.get(T(), a.accountant.accessToken);
    expect(empty.status).toBe(200);
    expectDocumented('getDocumentTemplate', empty, 'empty');
    expect(empty.body).toEqual({
      propertyId: P,
      version: 0,
      footerText: null,
      logoImageId: null,
      signatureImageId: null,
      updatedAt: null,
    });
    const key = newKey(h);
    const up = await upload(admin, { purpose: 'logo', contentType: 'image/png' }, key);
    expect(up.status, JSON.stringify(up.body)).toBe(201);
    expectDocumented('requestDocumentTemplateImageUpload', up, 'upload');
    const imageId = up.body.imageId as string;
    expect(up.body.fields.key).toBe(`receivables/${a.tenantId}/${P}/templates/${imageId}`);
    // ADR-0007 (the OQ-139 precedent): a replay returns the same image id, freshly signed; the key reused otherwise is 422.
    const again = await upload(admin, { purpose: 'logo', contentType: 'image/png' }, key);
    expect([again.status, again.body.imageId]).toEqual([201, imageId]);
    const reused = await upload(admin, { purpose: 'signature', contentType: 'image/png' }, key);
    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect((await upload(admin, { purpose: 'logo', contentType: 'image/png' }, null)).status).toBe(400);
    // Nothing stored under the key yet: the image is refused.
    const body = { version: 0, footerText: 'Thank you', logoImageId: imageId, signatureImageId: null };
    const missing = await h.put(T(), admin, body);
    expect(missing.status).toBe(400);
    expectDocumented('putDocumentTemplate', missing, 'missing image');
    h.uploads.stored(`receivables/${a.tenantId}/${P}/templates/${imageId}`, {
      contentType: 'image/png',
      sizeBytes: 2048,
    });
    const saved = await h.put(T(), admin, body);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expectDocumented('putDocumentTemplate', saved, 'saved');
    expect(saved.body).toMatchObject({ version: 1, footerText: 'Thank you', logoImageId: imageId });
    expect(JSON.stringify(saved.body)).not.toContain('receivables/');
    const stale = await h.put(T(), a.accountant.accessToken, { ...body, footerText: 'Again' });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    const next = await h.put(T(), a.accountant.accessToken, { ...body, version: 1, footerText: 'Version two' });
    expect([next.status, next.body.version]).toEqual([200, 2]);
    const audits = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM audit.audit_log WHERE action = 'receivables.document_template.updated' AND property_id = $1`,
      [P],
    );
    expect(audits[0]!.n).toBe('2');
  });

  it('RCT-04: validation: a footer over 500 characters, an SVG, an unknown purpose, a signature named as the logo, or an object key is 400', async () => {
    const current = (await h.get(T(), admin)).body.version as number;
    const base = { version: current, footerText: null, logoImageId: null, signatureImageId: null };
    expect((await h.put(T(), admin, { ...base, footerText: 'x'.repeat(501) })).status).toBe(400);
    expect((await h.put(T(), admin, { ...base, logoKey: 'receivables/x' })).status).toBe(400);
    expect((await upload(admin, { purpose: 'logo', contentType: 'image/svg+xml' })).status).toBe(400);
    expect((await upload(admin, { purpose: 'stamp', contentType: 'image/png' })).status).toBe(400);
    const sig = await upload(admin, { purpose: 'signature', contentType: 'image/jpeg' });
    h.uploads.stored(`receivables/${a.tenantId}/${P}/templates/${sig.body.imageId}`, {
      contentType: 'image/jpeg',
      sizeBytes: 1000,
    });
    const asLogo = await h.put(T(), admin, { ...base, logoImageId: sig.body.imageId });
    expect(asLogo.status).toBe(400);
    // Too large in the store (over 512 KiB) is refused too.
    const big = await upload(admin, { purpose: 'logo', contentType: 'image/png' });
    h.uploads.stored(`receivables/${a.tenantId}/${P}/templates/${big.body.imageId}`, {
      contentType: 'image/png',
      sizeBytes: 512 * 1024 + 1,
    });
    expect((await h.put(T(), admin, { ...base, logoImageId: big.body.imageId })).status).toBe(400);
  });

  it('RCT-04: the billing_setup row: property manager and auditor read but may not change it (403); front desk and a consumer may not read it (403)', async () => {
    for (const token of [a.pm.accessToken, a.auditor.accessToken]) expect((await h.get(T(), token)).status).toBe(200);
    const current = (await h.get(T(), admin)).body.version as number;
    const body = { version: current, footerText: null, logoImageId: null, signatureImageId: null };
    for (const token of [a.pm.accessToken, a.auditor.accessToken, a.frontDesk.accessToken, a.consumer.accessToken]) {
      const res = await h.put(T(), token, body);
      expect(res.status).toBe(403);
      expectDocumented('putDocumentTemplate', res, 'forbidden');
    }
    for (const token of [a.frontDesk.accessToken, a.consumer.accessToken])
      expect((await h.get(T(), token)).status).toBe(403);
    for (const token of [a.pm.accessToken, a.frontDesk.accessToken])
      expect((await upload(token, { purpose: 'logo', contentType: 'image/png' })).status).toBe(403);
  });

  it('@isolation BR-ACC-01: another tenant’s administrator naming this property is 404 with one denial row per attempt; an image of another property is refused', async () => {
    const foreign = await freshToken(h, b.admin);
    const before = Number((await denialRows(h, P))[0]!.n);
    expect((await h.get(T(), foreign)).status).toBe(404);
    expect(
      (await h.put(T(), foreign, { version: 0, footerText: null, logoImageId: null, signatureImageId: null })).status,
    ).toBe(404);
    expect((await upload(foreign, { purpose: 'logo', contentType: 'image/png' })).status).toBe(404);
    expect(Number((await denialRows(h, P))[0]!.n) - before).toBe(3);
    // An image issued for p2 cannot be named in p1's template.
    const other = await upload(admin, { purpose: 'logo', contentType: 'image/png' }, newKey(h), a.p2);
    expect(other.status).toBe(201);
    h.uploads.stored(`receivables/${a.tenantId}/${a.p2}/templates/${other.body.imageId}`, {
      contentType: 'image/png',
      sizeBytes: 10,
    });
    const current = (await h.get(T(), admin)).body.version as number;
    const res = await h.put(T(), admin, {
      version: current,
      footerText: null,
      logoImageId: other.body.imageId,
      signatureImageId: null,
    });
    expect(res.status).toBe(400);
  });
});

describe('RCT-01 / RCT-05 / API-07 the receipt PDF links, render and delivery over HTTP', () => {
  it('RCT-01: 409 pdf_not_rendered until the worker renders; then a short-lived signed link by UUID for every staff role; the consumer is 403 on the staff route', async () => {
    const { receiptId } = await paidCash('D-1');
    const path = `/properties/${P}/receipts/${receiptId}/pdf`;
    const before = await h.get(path, admin);
    expect(before.status).toBe(409);
    expectDocumented('getReceiptPdfLink', before, 'not rendered');
    expect(before.body.error.details).toEqual([{ reason: 'pdf_not_rendered' }]);
    expect(await renderAll()).toContain('rendered');
    for (const token of [
      admin,
      a.pm.accessToken,
      a.accountant.accessToken,
      a.frontDesk.accessToken,
      a.auditor.accessToken,
    ]) {
      const res = await h.get(path, token);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expectDocumented('getReceiptPdfLink', res, 'link');
      // F2: the link names the key of the recorded render (UUIDs only).
      expect(res.body.url).toMatch(new RegExp(`/receipts/${receiptId}/[0-9a-f-]{36}\\.pdf`));
      expect(res.body.url).not.toMatch(/\/\d{6}/);
    }
    expect((await h.get(path, a.consumer.accessToken)).status).toBe(403);
  });

  it('@isolation BR-ACC-01: another tenant, another property’s staff and an unknown id are 404 with one denial row per attempt', async () => {
    const { receiptId } = await paidCash('D-2');
    await renderAll();
    const path = `/properties/${P}/receipts/${receiptId}/pdf`;
    const before = Number((await denialRows(h, receiptId))[0]!.n);
    expect((await h.get(path, await freshToken(h, b.admin))).status).toBe(404);
    expect((await h.get(`/properties/${a.p2}/receipts/${receiptId}/pdf`, admin)).status).toBe(404);
    expect(Number((await denialRows(h, receiptId))[0]!.n) - before).toBe(2);
    expect((await h.get(`/properties/${P}/receipts/${h.ids.next()}/pdf`, admin)).status).toBe(404);
    expect((await h.get(`/properties/${P}/receipts/not-a-uuid/pdf`, admin)).status).toBe(400);
  });

  it('RCT-05 / BR-ACC-02: the payer’s receipt is delivered once per version on the enabled channels and listed under /me with its PDF; another consumer is 404 with a denial row', async () => {
    const resident = await consumerFor('+919800000961', 'D-3', 'Slice Six Resident');
    const other = await consumerFor('+919800000962', 'D-4', 'Slice Six Neighbour');
    const { receiptId } = await paidCash('D-3');
    const mine = `/me/receipts/${receiptId}/pdf`;
    const early = await h.get(mine, resident, { propertyId: P });
    expect(early.status).toBe(409);
    expectDocumented('getMyReceiptPdfLink', early, 'not rendered');
    await renderAll();
    const link = await h.get(mine, resident, { propertyId: P });
    expect(link.status, JSON.stringify(link.body)).toBe(200);
    expectDocumented('getMyReceiptPdfLink', link, 'mine');
    const before = Number((await denialRows(h, receiptId))[0]!.n);
    expect((await h.get(mine, other, { propertyId: P })).status).toBe(404);
    expect(Number((await denialRows(h, receiptId))[0]!.n) - before).toBe(1);
    expect(
      (await h.get('/me/receipts', resident, { propertyId: P, limit: 50 })).body.items.map((r: { id: string }) => r.id),
    ).toContain(receiptId);
    // The delivery leaves through the outbox (receipt.rendered.v1); the notifier writes one notice request (I7 slice 3, OQ-342).
    const events = await sql<{ id: string; tenant_id: string; property_id: string; payload: Record<string, unknown> }>(
      h,
      `SELECT id, tenant_id, property_id, payload FROM receivables.outbox_event WHERE aggregate_id = $1 AND type = $2`,
      [receiptId, RECEIPT_RENDERED],
    );
    expect(events).toHaveLength(1);
    expect(RECEIPT_DOCUMENT_EVENT_SCHEMAS[RECEIPT_RENDERED].safeParse(events[0]!.payload).success).toBe(true);
    const requests: NotificationRequest[] = [];
    const notifier = new ReceivablesNotifier({ uow: recordingRequests(uowOf(h), (r) => requests.push(r)) });
    const e = events[0]!;
    const input = {
      eventId: e.id,
      tenantId: e.tenant_id,
      propertyId: e.property_id,
      payload: e.payload as {
        receiptId: string;
        paymentId: string;
        accountId: string;
        state: 'issued';
        receiptVersion: number;
      },
    };
    expect(await notifier.handleReceiptRendered(input)).toBe('sent');
    expect(await notifier.handleReceiptRendered(input)).toBe('duplicate');
    // A15 (I7 slice 3, ADR-0018 M4 / OQ-342): one request with no channel replaces one delivery per plan channel; the plan's
    // channels (email and in-app here) are decided by Communications intake, proven in the worker pipeline suite.
    const sent = requests.filter((d) => d.data.receiptId === receiptId);
    expect(sent.map((d) => d.channel ?? null)).toEqual([null]);
    expect(sent.every((d) => d.templateKey === 'receivables.receipt.issued' && 'memberId' in d.recipient)).toBe(true);
    const [doc] = await sql<{ outcome: string; v: number }>(
      h,
      `SELECT delivery_outcome AS outcome, delivered_receipt_version AS v FROM receivables.receipt_document WHERE receipt_id = $1`,
      [receiptId],
    );
    expect(doc).toEqual({ outcome: 'sent', v: 1 });
    // CLAUDE.md section 10: no log line of the render or the notice carries a name, the number or the token.
    const text = JSON.stringify([logs, sent]);
    for (const needle of ['Slice Six Resident', String(printed.at(-1)?.number), 'verify/receipts'])
      expect(text, needle).not.toContain(needle);
  });

  it('RCT-06: a reversal re-renders the receipt as cancelled; the same link then serves the cancelled PDF and the number is kept', async () => {
    const { paymentId, receiptId } = await paidCash('D-1', 50_000);
    await renderAll();
    const asked = await h.req('post', `/properties/${P}/payments/${paymentId}/reversal-requests`, {
      token: a.accountant.accessToken,
      body: { reason: 'Entered twice' },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    const q = (asked.body.reversalRequests as { id: string; state: string; version: number }[]).find(
      (r) => r.state === 'pending',
    )!;
    const done = await h.req('post', `/properties/${P}/payments/${paymentId}/reversal-requests/${q.id}/approve`, {
      token: a.pm.accessToken,
      body: { version: q.version },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(await renderAll()).toContain('rendered');
    const last = printed.at(-1)!;
    expect(last).toMatchObject({ watermark: 'Cancelled', number: done.body.receipt.number });
    const [doc] = await sql<{ v: number }>(
      h,
      `SELECT rendered_receipt_version AS v FROM receivables.receipt_document WHERE receipt_id = $1`,
      [receiptId],
    );
    expect(doc!.v).toBe(2);
  });
});

describe('PAY-04 / OQ-119 the instrument link over HTTP', () => {
  it('PAY-04: a payment without a photo is 409 no_instrument; with one, a signed link to its stored key; the consumer is 403; another tenant is 404 with a denial row', async () => {
    const { paymentId } = await paidCash('D-2', 10_000);
    const path = `/properties/${P}/payments/${paymentId}/instrument`;
    const none = await h.get(path, a.accountant.accessToken);
    expect(none.status).toBe(409);
    expectDocumented('getPaymentInstrumentLink', none, 'none');
    expect(none.body.error.details).toEqual([{ reason: 'no_instrument' }]);
    // A cheque recorded with an uploaded photo.
    const up = await h.req('post', `/properties/${P}/payments/instrument-uploads`, {
      token: a.accountant.accessToken,
      body: { contentType: 'image/jpeg' },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(up.status).toBe(201);
    h.uploads.stored(up.body.key, { contentType: 'image/jpeg', sizeBytes: 4096 });
    expect((await postInvoice(h, admin, P, unitBody(units['D-4']!, [LINE]))).status).toBe(201);
    const account = (await accountOf(h, P, units['D-4']!))!.id;
    const chq = await h.req('post', `/properties/${P}/payments/offline`, {
      token: a.accountant.accessToken,
      body: {
        accountId: account,
        mode: 'cheque',
        amountMinor: 20_000,
        paymentDate: today(),
        bankName: 'Synthetic Bank',
        chequeNumber: '004411',
        chequeDate: today(),
        instrumentUploadKey: up.body.key,
      },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(chq.status, JSON.stringify(chq.body)).toBe(201);
    const link = await h.get(`/properties/${P}/payments/${chq.body.id}/instrument`, a.auditor.accessToken);
    expect(link.status, JSON.stringify(link.body)).toBe(200);
    expectDocumented('getPaymentInstrumentLink', link, 'link');
    expect(link.body.url).toContain(up.body.key);
    expect((await h.get(path, a.consumer.accessToken)).status).toBe(403);
    // Front desk records cash only (OQ-105) and holds no payment:read: 403.
    expect((await h.get(path, a.frontDesk.accessToken)).status).toBe(403);
    const before = Number((await denialRows(h, chq.body.id))[0]!.n);
    expect(
      (await h.get(`/properties/${P}/payments/${chq.body.id}/instrument`, await freshToken(h, b.admin))).status,
    ).toBe(404);
    expect(Number((await denialRows(h, chq.body.id))[0]!.n) - before).toBe(1);
  });
});

describe('RCT-08 / ADR-0008 A2 and B the public verification route (OQ-160: POST body)', () => {
  const verify = (body: unknown, headers: Record<string, string> = {}) =>
    h.req('post', '/public/receipts/verifications', { body, headers });
  const UNKNOWN = 'AQ' + 'AbCdEfGhIjKlMnOpQrSt_-AbCdEfGhIjKlMnOpQrSt'.slice(0, 42);

  it('RCT-08: unauthenticated; an unknown or malformed token is 404 NOT_FOUND with no detail, never 401', async () => {
    for (const token of [UNKNOWN, 'AbCdEfGhIjKlMnOpQrSt_-', 'x', 'RC-2627-000001', 'A'.repeat(200)]) {
      const res = await verify({ token }, { 'x-forwarded-for': '203.0.113.50' });
      expect(res.status, token).toBe(404);
      expectDocumented('verifyReceipt', res, token);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(res.body.error.details).toEqual([]);
    }
  });

  it('RCT-08 / ADR-0008 A2: the answer schema is exactly the five fields (strict)', () => {
    const ok = {
      number: 'RC/2627/000001',
      date: '2026-11-27',
      amount: { minor: 100, currency: 'INR' },
      propertyName: 'Green Meadows',
      status: 'VALID',
    };
    expect(PublicReceiptVerificationView.safeParse(ok).success).toBe(true);
    expect(PublicReceiptVerificationView.safeParse({ ...ok, tenantId: a.tenantId }).success).toBe(false);
  });

  it('API-05: the route is not exempt from the client-version check (426 below the minimum)', async () => {
    const res = await verify({ token: UNKNOWN }, { 'X-Client-Version': '0.0.1' });
    expect(res.status).toBe(426);
    expect(MIN_CLIENT_VERSION).not.toBe('0.0.1');
  });

  it('OQ-160: the GET route by token is gone (never released)', async () => {
    expect((await h.req('get', `/public/receipts/verify/${UNKNOWN}`)).status).toBe(404);
  });

  it('NFR-07 / RCT-08: limited per source address: after 30 in a minute the answer is 429 RATE_LIMITED', async () => {
    const statuses: number[] = [];
    await freshRateWindow();
    for (let i = 0; i < 31; i += 1)
      statuses.push((await verify({ token: UNKNOWN }, { 'x-forwarded-for': '198.51.100.77' })).status);
    expect(statuses.slice(0, 30).every((s) => s === 404 || s === 429)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });
});
