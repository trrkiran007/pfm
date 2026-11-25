import { InvoiceService, StatementExportService, statementPdfKey } from '@propsquare/application-receivables';
import { STATEMENT_REQUESTED_V1, type EventEnvelope } from '@propsquare/contracts';
import { UuidV7Generator } from '@propsquare/platform';
import { FixedClock, type Actor } from '@propsquare/shared-kernel';
import { extractText, getDocumentProxy } from 'unpdf';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChromiumInvoicePdfRenderer } from '../src/composition/invoice-pdf';
import { ChromiumPdfRenderer } from '../src/composition/pdf-renderer';
import { StatementRenderHandler } from '../src/receivables/statement-export.handler';
import { startObjectStore, type WorkerObjectStore } from './support/object-store';
import { startWorkerDb, type WorkerDb } from './support/db';
import {
  fakeParties,
  flat,
  receivablesDepsFor,
  seedBilling,
  TEST_WEB_BASE_URL,
  type FakeProperty,
} from './support/receivables';

/**
 * I4 slice 7 (BIL-13, BR-ACC-01, NFR-08, ADR-0008): a statement export is requested under an Idempotency-Key in one transaction
 * with its event; the worker renders it once to its UUID key; the signed link works while it is valid; another tenant's account
 * or export is not found. The statement is read back from its PDF with unpdf.
 */
let db: WorkerDb;
let objects: WorkerObjectStore;
const ids = new UuidV7Generator();
const TYPE = ids.next();
const KOLKATA_FIRST = new Date('2026-11-30T19:00:00Z');
const FROM = '2026-12-01';
const TO = '2026-12-31';

beforeAll(async () => {
  db = await startWorkerDb();
  objects = await startObjectStore();
}, 300_000);
afterAll(async () => {
  await objects?.stop();
  await db?.stop();
});

async function pdfText(bytes: Uint8Array): Promise<string> {
  const doc = await getDocumentProxy(new Uint8Array(bytes));
  const { text } = await extractText(doc, { mergePages: true });
  return text.replace(/\s+/g, ' ');
}

/** One unit with one ad-hoc levy of Rs 70.00 (its account carries the ledger), and the staff actor that may read it. */
async function unitAccount() {
  const tenantId = ids.next();
  const propertyId = ids.next();
  const unit = ids.next();
  const member = ids.next();
  const fp: FakeProperty = {
    tenantId,
    propertyId,
    timezone: 'Asia/Kolkata',
    units: [flat(unit, ids.next(), TYPE, 'A-101')],
    occupants: { [unit]: member },
    members: [{ id: member, name: 'Asha Rao', status: 'active' }],
  };
  await seedBilling(db, { tenantId, propertyId, invoiceDay: 1, runMode: 'wait_for_approval', units: [unit] });
  const clock = new FixedClock(KOLKATA_FIRST);
  const deps = receivablesDepsFor(db, clock, fakeParties([fp]));
  const actor: Actor = {
    userId: ids.next(),
    sessionId: ids.next(),
    isPlatformAdmin: false,
    activeTenantId: tenantId,
    activePropertyId: propertyId,
    grants: [{ role: 'TENANT_ADMIN', tenantId, propertyId: null }],
  };
  const meta = { requestId: 'st1', ip: null, userAgent: null };
  const created = await new InvoiceService(deps).create(
    actor,
    propertyId,
    { target: { unitId: unit }, lines: [{ description: 'Levy', hsnSac: null, taxRateBp: 0, amountMinor: 7000 }] },
    { key: ids.next(), requestHash: ids.next() },
    meta,
  );
  expect(created.ok, JSON.stringify(created)).toBe(true);
  const accountId = (
    await db.superPool.query<{ account_id: string }>(
      `SELECT account_id FROM receivables.invoice WHERE property_id = $1`,
      [propertyId],
    )
  ).rows[0]!.account_id;
  return { tenantId, propertyId, accountId, actor, meta, deps, clock };
}

function serviceOf(
  p: Awaited<ReturnType<typeof unitAccount>>,
  renders: { count: number },
  renderer: ChromiumInvoicePdfRenderer,
) {
  return new StatementExportService(p.deps, {
    objects: objects.store,
    renderer: {
      renderStatement: async (snapshot) => {
        renders.count += 1;
        return renderer.renderStatement(snapshot);
      },
    },
    linkSeconds: 300,
  });
}

async function statementEvent(propertyId: string): Promise<EventEnvelope> {
  const row = (
    await db.superPool.query(
      `SELECT id, tenant_id, property_id, aggregate_id, type, payload, occurred_at, traceparent
         FROM receivables.outbox_event WHERE type = $1 AND property_id = $2`,
      [STATEMENT_REQUESTED_V1, propertyId],
    )
  ).rows[0]!;
  return {
    id: row.id,
    type: row.type,
    occurredAt: new Date(row.occurred_at).toISOString(),
    tenantId: row.tenant_id,
    propertyId: row.property_id,
    aggregateId: row.aggregate_id,
    payload: row.payload,
    traceparent: row.traceparent ?? null,
  };
}

describe('BIL-13 statement exports (request under Idempotency-Key, one event, render once, signed link)', () => {
  it('BIL-13: a request writes the export and statement.requested.v1 in one transaction; the same key replays, another payload is refused', async () => {
    const p = await unitAccount();
    const svc = serviceOf(
      p,
      { count: 0 },
      new ChromiumInvoicePdfRenderer(new ChromiumPdfRenderer(), TEST_WEB_BASE_URL),
    );
    const key = ids.next();
    const first = await svc.request(
      p.actor,
      p.propertyId,
      p.accountId,
      { from: FROM, to: TO },
      { key, requestHash: 'h-1' },
      p.meta,
    );
    expect(first.ok, JSON.stringify(first)).toBe(true);
    if (!first.ok) return;
    const body = first.value.body;
    expect(body.state).toBe('requested');
    expect(body.url).toBeNull();
    const rows = await db.superPool.query(
      `SELECT state, pdf_key FROM receivables.statement_export WHERE property_id = $1`,
      [p.propertyId],
    );
    expect(rows.rows).toEqual([{ state: 'requested', pdf_key: null }]);
    const event = await db.superPool.query(
      `SELECT payload FROM receivables.outbox_event WHERE type = $1 AND property_id = $2`,
      [STATEMENT_REQUESTED_V1, p.propertyId],
    );
    expect(event.rows).toHaveLength(1);
    expect(event.rows[0]!.payload).toEqual({
      statementExportId: body.id,
      accountId: p.accountId,
      periodFrom: FROM,
      periodTo: TO,
    });

    const replay = await svc.request(
      p.actor,
      p.propertyId,
      p.accountId,
      { from: FROM, to: TO },
      { key, requestHash: 'h-1' },
      p.meta,
    );
    expect(replay.ok && replay.value.replayed).toBe(true);
    expect(replay.ok && replay.value.body.id).toBe(body.id);
    const reused = await svc.request(
      p.actor,
      p.propertyId,
      p.accountId,
      { from: FROM, to: '2026-12-30' },
      { key, requestHash: 'h-2' },
      p.meta,
    );
    expect(reused.ok).toBe(false);
    expect(!reused.ok && reused.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const count = await db.superPool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.statement_export WHERE property_id = $1`,
      [p.propertyId],
    );
    expect(count.rows[0]!.n).toBe('1');
  });

  it('BIL-13: a range of 366 days is accepted and one of 367 days is refused with nothing written', async () => {
    const p = await unitAccount();
    const svc = serviceOf(
      p,
      { count: 0 },
      new ChromiumInvoicePdfRenderer(new ChromiumPdfRenderer(), TEST_WEB_BASE_URL),
    );
    const accepted = await svc.request(
      p.actor,
      p.propertyId,
      p.accountId,
      { from: '2025-01-01', to: '2026-01-01' },
      { key: ids.next(), requestHash: 'r-366' },
      p.meta,
    );
    expect(accepted.ok, JSON.stringify(accepted)).toBe(true);
    const refused = await svc.request(
      p.actor,
      p.propertyId,
      p.accountId,
      { from: '2025-01-01', to: '2026-01-02' },
      { key: ids.next(), requestHash: 'r-367' },
      p.meta,
    );
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.error.code).toBe('VALIDATION_FAILED');
    const count = await db.superPool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.statement_export WHERE property_id = $1`,
      [p.propertyId],
    );
    expect(count.rows[0]!.n).toBe('1');
  });

  it('BIL-13: an actor with no grant on the property is refused and nothing is written', async () => {
    const p = await unitAccount();
    const svc = serviceOf(
      p,
      { count: 0 },
      new ChromiumInvoicePdfRenderer(new ChromiumPdfRenderer(), TEST_WEB_BASE_URL),
    );
    const stranger: Actor = { ...p.actor, grants: [] };
    const r = await svc.request(
      stranger,
      p.propertyId,
      p.accountId,
      { from: FROM, to: TO },
      { key: ids.next(), requestHash: 'p-1' },
      p.meta,
    );
    expect(r.ok).toBe(false);
    const count = await db.superPool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.statement_export WHERE property_id = $1`,
      [p.propertyId],
    );
    expect(count.rows[0]!.n).toBe('0');
  });

  it('BIL-13: a duplicate statement.requested event renders once; the PDF shows the closing balance; the signed link fetches it', async () => {
    const p = await unitAccount();
    const renderer = new ChromiumInvoicePdfRenderer(new ChromiumPdfRenderer(), TEST_WEB_BASE_URL);
    const renders = { count: 0 };
    const svc = serviceOf(p, renders, renderer);
    const created = await svc.request(
      p.actor,
      p.propertyId,
      p.accountId,
      { from: FROM, to: TO },
      { key: ids.next(), requestHash: 'g-1' },
      p.meta,
    );
    expect(created.ok, JSON.stringify(created)).toBe(true);
    if (!created.ok) return;
    const exportId = created.value.body.id;
    const logs: Record<string, unknown>[] = [];
    const handler = new StatementRenderHandler({ service: svc, log: (line) => logs.push(line) });
    const event = await statementEvent(p.propertyId);
    await handler.handle(event);
    await handler.handle(event);
    expect(renders.count).toBe(1);
    expect(logs.map((l) => l.outcome)).toEqual(['rendered', 'duplicate']);
    const row = (
      await db.superPool.query<{ state: string; pdf_key: string | null }>(
        `SELECT state, pdf_key FROM receivables.statement_export WHERE id = $1`,
        [exportId],
      )
    ).rows[0]!;
    expect(row.state).toBe('rendered');
    expect(row.pdf_key).toBe(statementPdfKey(p.tenantId, p.propertyId, exportId));
    const bytes = await objects.store.read(row.pdf_key!);
    expect(bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const text = await pdfText(bytes);
    expect(text).toContain('70.00');
    expect(text).toContain(FROM);
    const got = await svc.get(p.actor, p.propertyId, p.accountId, exportId, p.meta);
    expect(got.ok, JSON.stringify(got)).toBe(true);
    if (!got.ok) return;
    expect(got.value.state).toBe('rendered');
    expect(typeof got.value.url).toBe('string');
    const res = await fetch(got.value.url!);
    expect(res.status).toBe(200);
    await renderer.close();
  });

  it('m13 (fix 3, BIL-13): the statement PDF names the issuer, the property and the unit account, from the published reads', async () => {
    const p = await unitAccount();
    const renderer = new ChromiumInvoicePdfRenderer(new ChromiumPdfRenderer(), TEST_WEB_BASE_URL);
    const renders = { count: 0 };
    const svc = serviceOf(p, renders, renderer);
    const created = await svc.request(
      p.actor,
      p.propertyId,
      p.accountId,
      { from: FROM, to: TO },
      { key: ids.next(), requestHash: 'm13-1' },
      p.meta,
    );
    expect(created.ok, JSON.stringify(created)).toBe(true);
    if (!created.ok) return;
    const exportId = created.value.body.id;
    const handler = new StatementRenderHandler({ service: svc, log: () => undefined });
    await handler.handle(await statementEvent(p.propertyId));
    const row = (
      await db.superPool.query<{ pdf_key: string | null }>(
        `SELECT pdf_key FROM receivables.statement_export WHERE id = $1`,
        [exportId],
      )
    ).rows[0]!;
    const text = await pdfText(await objects.store.read(row.pdf_key!));
    expect(text).toContain('Issued by Worker Trust');
    expect(text).toContain('Property Green Meadows');
    expect(text).toContain('Unit A-101');
    expect(text).not.toContain('Asha Rao');
    await renderer.close();
  });

  it('@isolation BIL-13 / NFR-08: another tenant cannot render the export, and another account reads it as not found', async () => {
    const p = await unitAccount();
    const renderer = new ChromiumInvoicePdfRenderer(new ChromiumPdfRenderer(), TEST_WEB_BASE_URL);
    const renders = { count: 0 };
    const svc = serviceOf(p, renders, renderer);
    const created = await svc.request(
      p.actor,
      p.propertyId,
      p.accountId,
      { from: FROM, to: TO },
      { key: ids.next(), requestHash: 'i-1' },
      p.meta,
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const exportId = created.value.body.id;
    const otherTenant = ids.next();
    const outcome = await svc.renderRequested({
      tenantId: otherTenant,
      propertyId: p.propertyId,
      exportId,
      eventId: ids.next(),
    });
    expect(outcome).toBe('not_found');
    expect(renders.count).toBe(0);
    const row = (
      await db.superPool.query<{ state: string }>(`SELECT state FROM receivables.statement_export WHERE id = $1`, [
        exportId,
      ])
    ).rows[0]!;
    expect(row.state).toBe('requested');
    await expect(objects.store.read(statementPdfKey(otherTenant, p.propertyId, exportId))).rejects.toThrow();
    const wrongAccount = await svc.get(p.actor, p.propertyId, ids.next(), exportId, p.meta);
    expect(wrongAccount.ok).toBe(false);
    expect(!wrongAccount.ok && wrongAccount.error.code).toBe('NOT_FOUND');
    await renderer.close();
  });
});
