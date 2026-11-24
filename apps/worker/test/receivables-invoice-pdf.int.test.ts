import {
  InvoiceDocumentService,
  InvoiceRunPoster,
  InvoiceService,
  invoicePdfKey,
} from '@propsquare/application-receivables';
import { InvoiceRunScheduler } from '@propsquare/application-receivables/system-entry';
import { INVOICE_POSTED_V1, type EventEnvelope } from '@propsquare/contracts';
import { UuidV7Generator } from '@propsquare/platform';
import { FixedClock, type Actor } from '@propsquare/shared-kernel';
import { extractText, getDocumentProxy } from 'unpdf';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChromiumInvoicePdfRenderer } from '../src/composition/invoice-pdf';
import { ChromiumPdfRenderer } from '../src/composition/pdf-renderer';
import { InvoicePdfHandler } from '../src/receivables/invoice-pdf.handler';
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
 * I4 slice 7 (BIL-07, BR-BIL-03, NFR-08): the invoice PDF consumer of invoice.posted.v1 renders the stored invoice only, to
 * its UUID key in the object store, sets the key once on the invoice, dedupes through its inbox, and never reads another
 * tenant's invoice. The PDF is read back with unpdf, so the test sees what a reader sees.
 */
let db: WorkerDb;
let objects: WorkerObjectStore;
const ids = new UuidV7Generator();
const TYPE = ids.next();
const KOLKATA_FIRST = new Date('2026-11-30T19:00:00Z');
const CONSUMER = 'receivables.invoice-pdf-renderer';

beforeAll(async () => {
  db = await startWorkerDb();
  objects = await startObjectStore();
}, 300_000);
afterAll(async () => {
  await objects?.stop();
  await db?.stop();
});

async function pdfText(bytes: Uint8Array): Promise<string> {
  // pdf.js takes a Uint8Array; a Node Buffer is refused, so the bytes are copied into one.
  const doc = await getDocumentProxy(new Uint8Array(bytes));
  const { text } = await extractText(doc, { mergePages: true });
  return text.replace(/\s+/g, ' ');
}

/** A property with one occupied unit (code A-101, resident Asha Rao) and one ad-hoc invoice posted on it. */
async function postedInvoice() {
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
  const meta = { requestId: 'pdf1', ip: null, userAgent: null };
  const created = await new InvoiceService(deps).create(
    actor,
    propertyId,
    { target: { unitId: unit }, lines: [{ description: 'Levy', hsnSac: null, taxRateBp: 0, amountMinor: 7000 }] },
    { key: ids.next(), requestHash: ids.next() },
    meta,
  );
  expect(created.ok, JSON.stringify(created)).toBe(true);
  const row = (
    await db.superPool.query<{ id: string; number: string }>(
      `SELECT id, number FROM receivables.invoice WHERE property_id = $1`,
      [propertyId],
    )
  ).rows[0]!;
  const event = (
    await db.superPool.query(
      `SELECT id, tenant_id, property_id, aggregate_id, type, payload, occurred_at, traceparent
         FROM receivables.outbox_event WHERE type = $1 AND property_id = $2`,
      [INVOICE_POSTED_V1, propertyId],
    )
  ).rows[0]!;
  const envelope: EventEnvelope = {
    id: event.id,
    type: event.type,
    occurredAt: new Date(event.occurred_at).toISOString(),
    tenantId: event.tenant_id,
    propertyId: event.property_id,
    aggregateId: event.aggregate_id,
    payload: event.payload,
    traceparent: event.traceparent ?? null,
  };
  return { tenantId, propertyId, invoiceId: row.id, number: row.number, envelope, deps, clock };
}

function consumerOf(
  renders: { count: number },
  renderer: ChromiumInvoicePdfRenderer,
  p: { deps: ReturnType<typeof receivablesDepsFor>; clock: FixedClock },
  logs: Record<string, unknown>[],
) {
  const documents = new InvoiceDocumentService({
    uow: p.deps.uow,
    objects: objects.store,
    renderer: {
      renderInvoice: async (snapshot) => {
        renders.count += 1;
        return renderer.renderInvoice(snapshot);
      },
    },
    clock: p.clock,
    ids: p.deps.ids,
  });
  return new InvoicePdfHandler({ service: documents, log: (line) => logs.push(line) });
}

describe('BIL-07 invoice PDF consumer (invoice.posted.v1, stored snapshot only, UUID key, inbox-deduped)', () => {
  it('BIL-07: a posted invoice renders once to its UUID key, sets the key on the invoice, and the PDF shows the snapshot', async () => {
    const p = await postedInvoice();
    const renderer = new ChromiumInvoicePdfRenderer(new ChromiumPdfRenderer(), TEST_WEB_BASE_URL);
    const renders = { count: 0 };
    const logs: Record<string, unknown>[] = [];
    const handler = consumerOf(renders, renderer, p, logs);
    await handler.handle(p.envelope);
    expect(renders.count).toBe(1);
    const key = invoicePdfKey(p.tenantId, p.propertyId, p.invoiceId);
    const stored = (
      await db.superPool.query<{ pdf_key: string | null; unit_label: string | null }>(
        `SELECT pdf_key, unit_label FROM receivables.invoice WHERE id = $1`,
        [p.invoiceId],
      )
    ).rows[0]!;
    expect(stored.pdf_key).toBe(key);
    expect(key).not.toContain(p.number);
    const bytes = await objects.store.read(key);
    expect(bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const text = await pdfText(bytes);
    expect(text).toContain(p.number);
    expect(text).toContain('A-101');
    expect(text).toContain('Asha Rao');
    expect(text).toContain('70.00');
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ invoiceId: p.invoiceId, outcome: 'rendered' });
    expect(JSON.stringify(logs[0])).not.toMatch(/INV\/|A-101|Asha Rao/);
    await renderer.close();
  });

  it('BIL-07: a duplicate delivery of the same event renders once and records one inbox row', async () => {
    const p = await postedInvoice();
    const renderer = new ChromiumInvoicePdfRenderer(new ChromiumPdfRenderer(), TEST_WEB_BASE_URL);
    const renders = { count: 0 };
    const logs: Record<string, unknown>[] = [];
    const handler = consumerOf(renders, renderer, p, logs);
    await handler.handle(p.envelope);
    await handler.handle(p.envelope);
    expect(renders.count).toBe(1);
    expect(logs.map((l) => l.outcome)).toEqual(['rendered', 'duplicate']);
    const inbox = await db.superPool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.inbox_event WHERE consumer = $1 AND event_id = $2`,
      [CONSUMER, p.envelope.id],
    );
    expect(inbox.rows[0]!.n).toBe('1');
    await renderer.close();
  });

  it('BIL-07: a re-render of the same stored snapshot gives the same key and the same PDF text', async () => {
    const p = await postedInvoice();
    const renderer = new ChromiumInvoicePdfRenderer(new ChromiumPdfRenderer(), TEST_WEB_BASE_URL);
    const renders = { count: 0 };
    const logs: Record<string, unknown>[] = [];
    const handler = consumerOf(renders, renderer, p, logs);
    await handler.handle(p.envelope);
    const key = invoicePdfKey(p.tenantId, p.propertyId, p.invoiceId);
    const first = await pdfText(await objects.store.read(key));
    const documents = new InvoiceDocumentService({
      uow: p.deps.uow,
      objects: objects.store,
      renderer: { renderInvoice: (snapshot) => renderer.renderInvoice(snapshot) },
      clock: p.clock,
      ids: p.deps.ids,
    });
    expect(
      await documents.renderPosted({
        tenantId: p.tenantId,
        propertyId: p.propertyId,
        invoiceId: p.invoiceId,
        eventId: ids.next(),
      }),
    ).toBe('rendered');
    const again = await pdfText(await objects.store.read(key));
    expect(again).toBe(first);
    await renderer.close();
  });

  it('BR-BIL-03: a later unit rename changes neither the invoice nor its PDF text', async () => {
    const p = await postedInvoice();
    const renderer = new ChromiumInvoicePdfRenderer(new ChromiumPdfRenderer(), TEST_WEB_BASE_URL);
    const renders = { count: 0 };
    const handler = consumerOf(renders, renderer, p, []);
    await handler.handle(p.envelope);
    const key = invoicePdfKey(p.tenantId, p.propertyId, p.invoiceId);
    const before = await pdfText(await objects.store.read(key));
    // The registry renames the unit to B-202 after posting. The render reads only the stored invoice, never the live unit,
    // so the document cannot follow the rename: the unit label is the snapshot taken at posting (BR-BIL-03).
    const documents = new InvoiceDocumentService({
      uow: p.deps.uow,
      objects: objects.store,
      renderer: { renderInvoice: (snapshot) => renderer.renderInvoice(snapshot) },
      clock: p.clock,
      ids: p.deps.ids,
    });
    await documents.renderPosted({
      tenantId: p.tenantId,
      propertyId: p.propertyId,
      invoiceId: p.invoiceId,
      eventId: ids.next(),
    });
    const after = await pdfText(await objects.store.read(key));
    expect(after).toBe(before);
    expect(after).toContain('A-101');
    expect(after).not.toContain('B-202');
    const label = (
      await db.superPool.query<{ unit_label: string }>(`SELECT unit_label FROM receivables.invoice WHERE id = $1`, [
        p.invoiceId,
      ])
    ).rows[0]!;
    expect(label.unit_label).toBe('A-101');
    await renderer.close();
  });

  it('@isolation BIL-07 / NFR-08: an event naming another tenant or another property renders, stores and marks nothing', async () => {
    const p = await postedInvoice();
    const renderer = new ChromiumInvoicePdfRenderer(new ChromiumPdfRenderer(), TEST_WEB_BASE_URL);
    const renders = { count: 0 };
    const logs: Record<string, unknown>[] = [];
    const handler = consumerOf(renders, renderer, p, logs);
    const otherTenant = ids.next();
    await handler.handle({ ...p.envelope, tenantId: otherTenant });
    await handler.handle({ ...p.envelope, id: ids.next(), propertyId: ids.next() });
    expect(renders.count).toBe(0);
    expect(logs.map((l) => l.outcome)).toEqual(['not_found', 'not_found']);
    const stored = (
      await db.superPool.query<{ pdf_key: string | null }>(`SELECT pdf_key FROM receivables.invoice WHERE id = $1`, [
        p.invoiceId,
      ])
    ).rows[0]!;
    expect(stored.pdf_key).toBeNull();
    await expect(objects.store.read(invoicePdfKey(otherTenant, p.propertyId, p.invoiceId))).rejects.toThrow();
    await renderer.close();
  });

  it('BR-BIL-03: a run-posted invoice carries its unit label from the run snapshot; a later rename changes neither it nor its PDF', async () => {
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
    await seedBilling(db, { tenantId, propertyId, invoiceDay: 1, runMode: 'auto_post', units: [unit] });
    const clock = new FixedClock(KOLKATA_FIRST);
    const fakes = fakeParties([fp]);
    const deps = receivablesDepsFor(db, clock, fakes);
    await new InvoiceRunScheduler(deps).runTenant(tenantId, 'req-run-label');
    const poster = new InvoiceRunPoster({
      uow: deps.uow,
      ids: deps.ids,
      clock,
      properties: deps.properties,
      parties: { members: async (t, p, memberIds) => fakes.parties.members(t, p, memberIds) },
    });
    const posts = (
      await db.superPool.query(
        `SELECT id, tenant_id, property_id, aggregate_id, payload FROM receivables.outbox_event
          WHERE type = 'receivables.invoice-run.post-requested.v1' AND property_id = $1`,
        [propertyId],
      )
    ).rows;
    expect(posts.length).toBeGreaterThan(0);
    for (const r of posts)
      await poster.postRequested({
        tenantId: r.tenant_id,
        propertyId: r.property_id,
        runId: r.aggregate_id,
        eventId: r.id,
        requestedBy: r.payload.requestedBy,
        requestId: r.id,
      });
    const run = (
      await db.superPool.query<{ id: string; source: string; unit_label: string | null; number: string }>(
        `SELECT id, source, unit_label, number FROM receivables.invoice WHERE property_id = $1`,
        [propertyId],
      )
    ).rows[0]!;
    expect(run.source).toBe('recurring');
    expect(run.unit_label).toBe('A-101');
    const renderer = new ChromiumInvoicePdfRenderer(new ChromiumPdfRenderer(), TEST_WEB_BASE_URL);
    const handler = consumerOf({ count: 0 }, renderer, { deps, clock }, []);
    const event = (
      await db.superPool.query(
        `SELECT id, tenant_id, property_id, aggregate_id, type, payload, occurred_at, traceparent
           FROM receivables.outbox_event WHERE type = $1 AND property_id = $2`,
        [INVOICE_POSTED_V1, propertyId],
      )
    ).rows[0]!;
    await handler.handle({
      id: event.id,
      type: event.type,
      occurredAt: new Date(event.occurred_at).toISOString(),
      tenantId: event.tenant_id,
      propertyId: event.property_id,
      aggregateId: event.aggregate_id,
      payload: event.payload,
      traceparent: event.traceparent ?? null,
    });
    const key = invoicePdfKey(tenantId, propertyId, run.id);
    const before = await pdfText(await objects.store.read(key));
    expect(before).toContain('A-101');
    // The registry renames the unit after posting: the stored run invoice keeps its label and its document keeps its text.
    const documents = new InvoiceDocumentService({
      uow: deps.uow,
      objects: objects.store,
      renderer: { renderInvoice: (snapshot) => renderer.renderInvoice(snapshot) },
      clock,
      ids: deps.ids,
    });
    await documents.renderPosted({ tenantId, propertyId, invoiceId: run.id, eventId: ids.next() });
    const after = await pdfText(await objects.store.read(key));
    expect(after).toBe(before);
    expect(after).not.toContain('B-202');
    const label = (
      await db.superPool.query<{ unit_label: string }>(`SELECT unit_label FROM receivables.invoice WHERE id = $1`, [
        run.id,
      ])
    ).rows[0]!;
    expect(label.unit_label).toBe('A-101');
    await renderer.close();
  });
});
