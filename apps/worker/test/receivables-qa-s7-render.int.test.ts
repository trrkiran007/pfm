import {
  InvoiceDocumentService,
  InvoiceService,
  StatementExportService,
  invoicePdfKey,
  statementPdfKey,
} from '@propsquare/application-receivables';
import { INVOICE_POSTED_V1, STATEMENT_REQUESTED_V1, type EventEnvelope } from '@propsquare/contracts';
import { UuidV7Generator } from '@propsquare/platform';
import { FixedClock, type Actor } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvoicePdfHandler } from '../src/receivables/invoice-pdf.handler';
import { StatementRenderHandler } from '../src/receivables/statement-export.handler';
import { startObjectStore, type WorkerObjectStore } from './support/object-store';
import { startWorkerDb, type WorkerDb } from './support/db';
import { fakeParties, flat, receivablesDepsFor, seedBilling, type FakeProperty } from './support/receivables';

/**
 * Independent contract-tester probes, I4 slice 7 worker consumers (BIL-07, BIL-13, ADR-0006, CLAUDE.md section 9): the
 * invoice.posted and statement.requested consumers against real PostgreSQL and the S3 API of the object store. Probes: a
 * duplicate delivery renders once (one after the other, and at the same moment), a failed render leaves nothing behind and
 * the redelivery succeeds, an event naming another tenant's or property's document renders nothing and writes nothing, and
 * every stored key names UUIDs only. The renderers here count calls and return fixed PDF bytes: the HTML to PDF step has its
 * own tests, this file probes the consumers around it.
 */
let db: WorkerDb;
let objects: WorkerObjectStore;
const ids = new UuidV7Generator();
const TYPE = ids.next();
const NOW = new Date('2026-11-30T19:00:00Z');
const PDF = Buffer.from('%PDF-1.4\n% qa s7 render\n%%EOF\n', 'latin1');
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

beforeAll(async () => {
  db = await startWorkerDb();
  objects = await startObjectStore();
}, 300_000);
afterAll(async () => {
  await objects?.stop();
  await db?.stop();
});

interface Counter {
  invoice: number;
  statement: number;
  failNext: boolean;
}

async function tenantWithInvoice() {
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
  const meta = { requestId: 'qa-s7', ip: null, userAgent: null };
  const created = await new InvoiceService(deps).create(
    actor,
    propertyId,
    { target: { unitId: unit }, lines: [{ description: 'Levy', hsnSac: null, taxRateBp: 0, amountMinor: 7000 }] },
    { key: ids.next(), requestHash: ids.next() },
    meta,
  );
  expect(created.ok, JSON.stringify(created)).toBe(true);
  const row = (
    await db.superPool.query<{ id: string; account_id: string; number: string }>(
      `SELECT id, account_id, number FROM receivables.invoice WHERE property_id = $1`,
      [propertyId],
    )
  ).rows[0]!;
  return {
    tenantId,
    propertyId,
    invoiceId: row.id,
    accountId: row.account_id,
    number: row.number,
    deps,
    clock,
    actor,
    meta,
  };
}
type Tenant = Awaited<ReturnType<typeof tenantWithInvoice>>;

function wiring(t: Tenant, counter: Counter) {
  const renderer = {
    renderInvoice: async () => {
      counter.invoice += 1;
      // Keep the window open so truly concurrent deliveries overlap.
      await new Promise((r) => setTimeout(r, 150));
      if (counter.failNext) {
        counter.failNext = false;
        throw new Error('qa: renderer failed');
      }
      return PDF;
    },
    renderStatement: async () => {
      counter.statement += 1;
      await new Promise((r) => setTimeout(r, 150));
      if (counter.failNext) {
        counter.failNext = false;
        throw new Error('qa: renderer failed');
      }
      return PDF;
    },
  };
  const documents = new InvoiceDocumentService({
    uow: t.deps.uow,
    objects: objects.store,
    renderer,
    clock: t.clock,
    ids: t.deps.ids,
  });
  const exports = new StatementExportService(t.deps, { objects: objects.store, renderer, linkSeconds: 300 });
  return {
    invoiceHandler: new InvoicePdfHandler({ service: documents, log: () => undefined }),
    statementHandler: new StatementRenderHandler({ service: exports, log: () => undefined }),
    exports,
  };
}

async function eventOf(type: string, propertyId: string, aggregate?: string): Promise<EventEnvelope> {
  const row = (
    await db.superPool.query(
      `SELECT id, tenant_id, property_id, aggregate_id, type, payload, occurred_at, traceparent
         FROM receivables.outbox_event WHERE type = $1 AND property_id = $2 ${aggregate ? 'AND aggregate_id = $3' : ''}
        ORDER BY id LIMIT 1`,
      aggregate ? [type, propertyId, aggregate] : [type, propertyId],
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

const inboxRows = async (consumer: string, eventId: string) =>
  Number(
    (
      await db.superPool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM receivables.inbox_event WHERE consumer = $1 AND event_id = $2`,
        [consumer, eventId],
      )
    ).rows[0]!.n,
  );
const pdfKeyOf = async (invoiceId: string) =>
  (
    await db.superPool.query<{ pdf_key: string | null }>(`SELECT pdf_key FROM receivables.invoice WHERE id = $1`, [
      invoiceId,
    ])
  ).rows[0]!.pdf_key;
const exists = async (key: string): Promise<boolean> => {
  try {
    return (await objects.store.read(key)).length > 0;
  } catch {
    return false;
  }
};

async function requestExport(t: Tenant, svc: StatementExportService) {
  const r = await svc.request(
    t.actor,
    t.propertyId,
    t.accountId,
    { from: '2026-12-01', to: '2026-12-31' },
    { key: ids.next(), requestHash: ids.next() },
    t.meta,
  );
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return r.ok ? r.value.body.id : '';
}

describe('BIL-07 invoice.posted consumer: duplicates, failures, isolation, keys', () => {
  it('BIL-07: a duplicate delivery after the first renders once, leaves one inbox row, one UUID key and the stored bytes', async () => {
    const t = await tenantWithInvoice();
    const counter: Counter = { invoice: 0, statement: 0, failNext: false };
    const { invoiceHandler } = wiring(t, counter);
    const event = await eventOf(INVOICE_POSTED_V1, t.propertyId);
    await invoiceHandler.handle(event);
    await invoiceHandler.handle(event);
    await invoiceHandler.handle(event);
    expect(counter.invoice).toBe(1);
    expect(await inboxRows('receivables.invoice-pdf-renderer', event.id)).toBe(1);
    const key = await pdfKeyOf(t.invoiceId);
    expect(key).toBe(invoicePdfKey(t.tenantId, t.propertyId, t.invoiceId));
    expect(key).toMatch(new RegExp(`^receivables/${UUID}/${UUID}/invoices/${UUID}\\.pdf$`));
    expect(key).not.toContain(t.number);
    expect((await objects.store.read(key!)).equals(PDF)).toBe(true);
  });

  it('BIL-07: the same event delivered at the same moment renders once and leaves one inbox row', async () => {
    const t = await tenantWithInvoice();
    const counter: Counter = { invoice: 0, statement: 0, failNext: false };
    const { invoiceHandler } = wiring(t, counter);
    const event = await eventOf(INVOICE_POSTED_V1, t.propertyId);
    await Promise.all(Array.from({ length: 6 }, () => invoiceHandler.handle(event)));
    expect(await inboxRows('receivables.invoice-pdf-renderer', event.id), 'durable state: one inbox row').toBe(1);
    expect(await pdfKeyOf(t.invoiceId)).toBe(invoicePdfKey(t.tenantId, t.propertyId, t.invoiceId));
    expect(counter.invoice, 'six simultaneous deliveries of one event must render once').toBe(1);
  });

  it('BIL-07: a render that fails leaves no key, no object and no inbox row; the redelivery then renders and records', async () => {
    const t = await tenantWithInvoice();
    const counter: Counter = { invoice: 0, statement: 0, failNext: true };
    const { invoiceHandler } = wiring(t, counter);
    const event = await eventOf(INVOICE_POSTED_V1, t.propertyId);
    await expect(invoiceHandler.handle(event)).rejects.toThrow('qa: renderer failed');
    expect(await pdfKeyOf(t.invoiceId)).toBeNull();
    expect(await inboxRows('receivables.invoice-pdf-renderer', event.id)).toBe(0);
    expect(await exists(invoicePdfKey(t.tenantId, t.propertyId, t.invoiceId))).toBe(false);
    await invoiceHandler.handle(event);
    expect(await pdfKeyOf(t.invoiceId)).not.toBeNull();
    expect(await inboxRows('receivables.invoice-pdf-renderer', event.id)).toBe(1);
  });

  it('BIL-07: a second event for an already rendered invoice keeps the same key and the same object (a re-render is idempotent)', async () => {
    const t = await tenantWithInvoice();
    const counter: Counter = { invoice: 0, statement: 0, failNext: false };
    const { invoiceHandler } = wiring(t, counter);
    const event = await eventOf(INVOICE_POSTED_V1, t.propertyId);
    await invoiceHandler.handle(event);
    const key = await pdfKeyOf(t.invoiceId);
    await invoiceHandler.handle({ ...event, id: ids.next() });
    expect(await pdfKeyOf(t.invoiceId)).toBe(key);
    expect((await objects.store.read(key!)).equals(PDF)).toBe(true);
    const versions = await db.superPool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.invoice WHERE property_id = $1`,
      [t.propertyId],
    );
    expect(versions.rows[0]!.n).toBe('1');
  });

  it("NFR-08: an event that names another tenant's invoice (or another property of the tenant) renders nothing and writes nothing", async () => {
    const owner = await tenantWithInvoice();
    const stranger = await tenantWithInvoice();
    const counter: Counter = { invoice: 0, statement: 0, failNext: false };
    const { invoiceHandler } = wiring(stranger, counter);
    const event = await eventOf(INVOICE_POSTED_V1, owner.propertyId);
    // The stranger's tenant and property, the owner's invoice id.
    const forged: EventEnvelope = {
      ...event,
      id: ids.next(),
      tenantId: stranger.tenantId,
      propertyId: stranger.propertyId,
    };
    await invoiceHandler.handle(forged);
    // The owner's tenant, the stranger's property.
    const wrongProperty: EventEnvelope = { ...event, id: ids.next(), propertyId: stranger.propertyId };
    await invoiceHandler.handle(wrongProperty).catch(() => undefined);
    expect(counter.invoice).toBe(0);
    expect(await pdfKeyOf(owner.invoiceId)).toBeNull();
    expect(await exists(invoicePdfKey(owner.tenantId, owner.propertyId, owner.invoiceId))).toBe(false);
    expect(await exists(invoicePdfKey(stranger.tenantId, stranger.propertyId, owner.invoiceId))).toBe(false);
    expect(await inboxRows('receivables.invoice-pdf-renderer', forged.id)).toBe(0);
  });
});

describe('BIL-13 statement.requested consumer: duplicates, failures, isolation, keys', () => {
  it('BIL-13: a duplicate delivery after the first renders once; a redelivery under a new event id renders nothing more', async () => {
    const t = await tenantWithInvoice();
    const counter: Counter = { invoice: 0, statement: 0, failNext: false };
    const { statementHandler, exports } = wiring(t, counter);
    const exportId = await requestExport(t, exports);
    const event = await eventOf(STATEMENT_REQUESTED_V1, t.propertyId, exportId);
    await statementHandler.handle(event);
    await statementHandler.handle(event);
    await statementHandler.handle({ ...event, id: ids.next() });
    expect(counter.statement).toBe(1);
    expect(await inboxRows('receivables.statement-renderer', event.id)).toBe(1);
    const row = (
      await db.superPool.query<{ state: string; pdf_key: string }>(
        `SELECT state, pdf_key FROM receivables.statement_export WHERE id = $1`,
        [exportId],
      )
    ).rows[0]!;
    expect(row.state).toBe('rendered');
    expect(row.pdf_key).toBe(statementPdfKey(t.tenantId, t.propertyId, exportId));
    expect(row.pdf_key).toMatch(new RegExp(`^receivables/${UUID}/${UUID}/statements/${UUID}\\.pdf$`));
    expect((await objects.store.read(row.pdf_key)).equals(PDF)).toBe(true);
  });

  it('BIL-13: the same event delivered at the same moment renders once and marks the export rendered once', async () => {
    const t = await tenantWithInvoice();
    const counter: Counter = { invoice: 0, statement: 0, failNext: false };
    const { statementHandler, exports } = wiring(t, counter);
    const exportId = await requestExport(t, exports);
    const event = await eventOf(STATEMENT_REQUESTED_V1, t.propertyId, exportId);
    await Promise.all(Array.from({ length: 6 }, () => statementHandler.handle(event)));
    expect(await inboxRows('receivables.statement-renderer', event.id), 'durable state: one inbox row').toBe(1);
    const row = (
      await db.superPool.query<{ state: string; version: number }>(
        `SELECT state, version FROM receivables.statement_export WHERE id = $1`,
        [exportId],
      )
    ).rows[0]!;
    expect(row.state).toBe('rendered');
    expect(counter.statement, 'six simultaneous deliveries of one event must render once').toBe(1);
  });

  it('BIL-13: a failed render leaves the export requested with no key and no inbox row; the redelivery renders it', async () => {
    const t = await tenantWithInvoice();
    const counter: Counter = { invoice: 0, statement: 0, failNext: true };
    const { statementHandler, exports } = wiring(t, counter);
    const exportId = await requestExport(t, exports);
    const event = await eventOf(STATEMENT_REQUESTED_V1, t.propertyId, exportId);
    await expect(statementHandler.handle(event)).rejects.toThrow('qa: renderer failed');
    const row = (
      await db.superPool.query<{ state: string; pdf_key: string | null }>(
        `SELECT state, pdf_key FROM receivables.statement_export WHERE id = $1`,
        [exportId],
      )
    ).rows[0]!;
    expect(row).toEqual({ state: 'requested', pdf_key: null });
    expect(await inboxRows('receivables.statement-renderer', event.id)).toBe(0);
    await statementHandler.handle(event);
    expect(
      (await db.superPool.query(`SELECT state FROM receivables.statement_export WHERE id = $1`, [exportId])).rows[0]!
        .state,
    ).toBe('rendered');
  });

  it("NFR-08: an event naming another tenant's export renders nothing, writes no object and records no inbox row", async () => {
    const owner = await tenantWithInvoice();
    const stranger = await tenantWithInvoice();
    const counter: Counter = { invoice: 0, statement: 0, failNext: false };
    const ownerWiring = wiring(owner, { invoice: 0, statement: 0, failNext: false });
    const { statementHandler } = wiring(stranger, counter);
    const exportId = await requestExport(owner, ownerWiring.exports);
    const event = await eventOf(STATEMENT_REQUESTED_V1, owner.propertyId, exportId);
    const forged: EventEnvelope = {
      ...event,
      id: ids.next(),
      tenantId: stranger.tenantId,
      propertyId: stranger.propertyId,
    };
    await statementHandler.handle(forged);
    expect(counter.statement).toBe(0);
    expect(
      (await db.superPool.query(`SELECT state, pdf_key FROM receivables.statement_export WHERE id = $1`, [exportId]))
        .rows[0],
    ).toEqual({ state: 'requested', pdf_key: null });
    expect(await exists(statementPdfKey(stranger.tenantId, stranger.propertyId, exportId))).toBe(false);
    expect(await inboxRows('receivables.statement-renderer', forged.id)).toBe(0);
  });

  it('BIL-13: a statement.requested payload carrying a number or a name is refused before any render', async () => {
    const t = await tenantWithInvoice();
    const counter: Counter = { invoice: 0, statement: 0, failNext: false };
    const { statementHandler, exports } = wiring(t, counter);
    const exportId = await requestExport(t, exports);
    const event = await eventOf(STATEMENT_REQUESTED_V1, t.propertyId, exportId);
    for (const extra of [{ number: t.number }, { name: 'Asha Rao' }]) {
      await expect(
        statementHandler.handle({ ...event, payload: { ...(event.payload as object), ...extra } }),
      ).rejects.toThrow();
    }
    expect(counter.statement).toBe(0);
  });

  it('BIL-13: an actor with no grant cannot create an export, so no event can name a document the actor may not read', async () => {
    const t = await tenantWithInvoice();
    const { exports } = wiring(t, { invoice: 0, statement: 0, failNext: false });
    const r = await exports.request(
      { ...t.actor, grants: [] },
      t.propertyId,
      t.accountId,
      { from: '2026-12-01', to: '2026-12-31' },
      { key: ids.next(), requestHash: ids.next() },
      t.meta,
    );
    expect(r.ok).toBe(false);
    const n = await db.superPool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.outbox_event WHERE type = $1 AND property_id = $2`,
      [STATEMENT_REQUESTED_V1, t.propertyId],
    );
    expect(n.rows[0]!.n).toBe('0');
  });
});
