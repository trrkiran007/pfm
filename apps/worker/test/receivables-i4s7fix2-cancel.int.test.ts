import {
  InvoiceDocumentService,
  InvoiceService,
  invoicePdfKey,
  type InvoiceDocumentSnapshot,
} from '@propsquare/application-receivables';
import { INVOICE_CANCELLED_V1, INVOICE_POSTED_V1, type EventEnvelope } from '@propsquare/contracts';
import { UuidV7Generator } from '@propsquare/platform';
import { FixedClock, type Actor } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvoiceCancelledPdfHandler } from '../src/receivables/invoice-cancelled-pdf.handler';
import { InvoicePdfHandler } from '../src/receivables/invoice-pdf.handler';
import { startObjectStore, type WorkerObjectStore } from './support/object-store';
import { startWorkerDb, type WorkerDb } from './support/db';
import { fakeParties, flat, receivablesDepsFor, seedBilling, type FakeProperty } from './support/receivables';

/**
 * I4 slice 7 fix 2, O1 (OQ-93, owner ruling): the PDF of a cancelled invoice prints only its issue facts and carries a CANCELLED
 * watermark with the cancellation date in the property's own timezone. The invoice.cancelled.v1 consumer re-renders the same
 * key; an invoice cancelled before its first render is rendered cancelled. The snapshot carries no settlement status.
 */
let db: WorkerDb;
let objects: WorkerObjectStore;
const ids = new UuidV7Generator();
const TYPE = ids.next();
// 19:00 UTC on 30 November is 00:30 on 1 December in Asia/Kolkata: the cancellation date is the property's, not UTC's.
const NOW = new Date('2026-11-30T19:00:00Z');
const PDF = Buffer.from('%PDF-1.4\n% fix2 cancel\n%%EOF\n', 'latin1');

beforeAll(async () => {
  db = await startWorkerDb();
  objects = await startObjectStore();
}, 300_000);
afterAll(async () => {
  await objects?.stop();
  await db?.stop();
});

async function tenantWithInvoice() {
  const tenantId = ids.next();
  const propertyId = ids.next();
  const unit = ids.next();
  const member = ids.next();
  const fp: FakeProperty = {
    tenantId,
    propertyId,
    timezone: 'Asia/Kolkata',
    units: [flat(unit, ids.next(), TYPE, 'C-101')],
    occupants: { [unit]: member },
    members: [{ id: member, name: 'Cancel Test', status: 'active' }],
  };
  await seedBilling(db, { tenantId, propertyId, invoiceDay: 1, runMode: 'wait_for_approval', units: [unit] });
  const clock = new FixedClock(NOW);
  const deps = receivablesDepsFor(db, clock, fakeParties([fp]));
  const actor: Actor = {
    userId: ids.next(),
    sessionId: ids.next(),
    isPlatformAdmin: false,
    activeTenantId: tenantId,
    activePropertyId: propertyId,
    grants: [{ role: 'TENANT_ADMIN', tenantId, propertyId: null }],
  };
  const meta = { requestId: 'fix2-cancel', ip: null, userAgent: null };
  const created = await new InvoiceService(deps).create(
    actor,
    propertyId,
    { target: { unitId: unit }, lines: [{ description: 'Levy', hsnSac: null, taxRateBp: 0, amountMinor: 7000 }] },
    { key: ids.next(), requestHash: ids.next() },
    meta,
  );
  expect(created.ok, JSON.stringify(created)).toBe(true);
  const row = (
    await db.superPool.query<{ id: string }>(`SELECT id FROM receivables.invoice WHERE property_id = $1`, [propertyId])
  ).rows[0]!;
  return { tenantId, propertyId, invoiceId: row.id, deps, clock, actor, meta };
}
type Tenant = Awaited<ReturnType<typeof tenantWithInvoice>>;

function renderers(snapshots: InvoiceDocumentSnapshot[]) {
  return {
    renderInvoice: async (snapshot: InvoiceDocumentSnapshot) => {
      snapshots.push(snapshot);
      return PDF;
    },
  };
}

function handlers(t: Tenant, snapshots: InvoiceDocumentSnapshot[]) {
  const documents = new InvoiceDocumentService({
    uow: t.deps.uow,
    objects: objects.store,
    renderer: renderers(snapshots),
    clock: t.clock,
    ids: t.deps.ids,
  });
  return {
    posted: new InvoicePdfHandler({ service: documents, log: () => undefined }),
    cancelled: new InvoiceCancelledPdfHandler({ service: documents, log: () => undefined }),
  };
}

async function eventOf(type: string, propertyId: string): Promise<EventEnvelope> {
  const row = (
    await db.superPool.query(
      `SELECT id, tenant_id, property_id, aggregate_id, type, payload, occurred_at, traceparent
         FROM receivables.outbox_event WHERE type = $1 AND property_id = $2 ORDER BY occurred_at DESC, id DESC LIMIT 1`,
      [type, propertyId],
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

async function cancel(t: Tenant) {
  const r = await new InvoiceService(t.deps).cancel(
    t.actor,
    t.propertyId,
    t.invoiceId,
    { reason: 'Raised in error', version: 1 },
    { key: ids.next(), requestHash: ids.next() },
    t.meta,
  );
  expect(r.ok, JSON.stringify(r)).toBe(true);
}

const pdfKeyOf = async (invoiceId: string) =>
  (
    await db.superPool.query<{ pdf_key: string | null }>(`SELECT pdf_key FROM receivables.invoice WHERE id = $1`, [
      invoiceId,
    ])
  ).rows[0]!.pdf_key;
const inboxRows = async (consumer: string, eventId: string) =>
  Number(
    (
      await db.superPool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM receivables.inbox_event WHERE consumer = $1 AND event_id = $2`,
        [consumer, eventId],
      )
    ).rows[0]!.n,
  );

describe('O1 (OQ-93) a cancelled invoice PDF: issue facts only, CANCELLED watermark with the property-local date', () => {
  it('O1: an invoice cancelled before its first render is rendered cancelled, dated in the property timezone, with no settlement status', async () => {
    const t = await tenantWithInvoice();
    const snapshots: InvoiceDocumentSnapshot[] = [];
    const { posted } = handlers(t, snapshots);
    await cancel(t);
    await posted.handle(await eventOf(INVOICE_POSTED_V1, t.propertyId));
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]!.cancelledOn, 'the cancellation date is property-local (Asia/Kolkata)').toBe('2026-12-01');
    expect(Object.keys(snapshots[0]!)).not.toContain('status');
    expect(await pdfKeyOf(t.invoiceId)).toBe(invoicePdfKey(t.tenantId, t.propertyId, t.invoiceId));
  });

  it('O1: an invoice rendered and then cancelled is re-rendered under the same key with the watermark; the cancel event renders once', async () => {
    const t = await tenantWithInvoice();
    const snapshots: InvoiceDocumentSnapshot[] = [];
    const { posted, cancelled } = handlers(t, snapshots);
    await posted.handle(await eventOf(INVOICE_POSTED_V1, t.propertyId));
    const key = await pdfKeyOf(t.invoiceId);
    expect(snapshots[0]!.cancelledOn).toBeNull();
    await cancel(t);
    const event = await eventOf(INVOICE_CANCELLED_V1, t.propertyId);
    await cancelled.handle(event);
    expect(snapshots).toHaveLength(2);
    expect(snapshots[1]!.cancelledOn).toBe('2026-12-01');
    expect(await pdfKeyOf(t.invoiceId), 'the key never changes').toBe(key);
    expect(await inboxRows('receivables.invoice-cancel-renderer', event.id)).toBe(1);
  });

  it('O1: a duplicate cancel event, delivered at the same moment, re-renders once and leaves one inbox row', async () => {
    const t = await tenantWithInvoice();
    const snapshots: InvoiceDocumentSnapshot[] = [];
    const { posted, cancelled } = handlers(t, snapshots);
    await posted.handle(await eventOf(INVOICE_POSTED_V1, t.propertyId));
    await cancel(t);
    const event = await eventOf(INVOICE_CANCELLED_V1, t.propertyId);
    await Promise.all(Array.from({ length: 4 }, () => cancelled.handle(event)));
    await cancelled.handle(event);
    expect(snapshots, 'one posted render and one cancelled render').toHaveLength(2);
    expect(await inboxRows('receivables.invoice-cancel-renderer', event.id)).toBe(1);
  });

  it('O1: the same state renders the same document content (determinism per state)', async () => {
    const t = await tenantWithInvoice();
    const snapshots: InvoiceDocumentSnapshot[] = [];
    const { posted } = handlers(t, snapshots);
    await cancel(t);
    const first = await eventOf(INVOICE_POSTED_V1, t.propertyId);
    await posted.handle(first);
    await posted.handle({ ...first, id: ids.next() });
    expect(snapshots).toHaveLength(2);
    expect(snapshots[1]).toEqual(snapshots[0]);
  });
});
