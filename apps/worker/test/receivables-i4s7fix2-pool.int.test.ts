import { InvoiceDocumentService, InvoiceService, invoicePdfKey } from '@propsquare/application-receivables';
import { INVOICE_POSTED_V1, type EventEnvelope } from '@propsquare/contracts';
import { createPool, UuidV7Generator, type Pool } from '@propsquare/platform';
import { FixedClock, type Actor } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvoicePdfHandler } from '../src/receivables/invoice-pdf.handler';
import { startObjectStore, type WorkerObjectStore } from './support/object-store';
import { startWorkerDb, type WorkerDb } from './support/db';
import { fakeParties, flat, receivablesDepsFor, seedBilling, type FakeProperty } from './support/receivables';

/**
 * I4 slice 7 fix pass 2, F5 rework (the Slice 6 M4 lesson): a render must not run while a pooled connection is held. Here the
 * pool of the runtime role is deliberately smaller than the render concurrency. While renders are in progress, an unrelated
 * query on the same pool must still answer promptly, and every delivery must finish once the renders are released.
 */
let db: WorkerDb;
let objects: WorkerObjectStore;
let small: Pool;
const ids = new UuidV7Generator();
const TYPE = ids.next();
const NOW = new Date('2026-11-30T19:00:00Z');
const PDF = Buffer.from('%PDF-1.4\n% fix2 pool\n%%EOF\n', 'latin1');

beforeAll(async () => {
  db = await startWorkerDb();
  objects = await startObjectStore();
  small = createPool({ connectionString: db.appUrl, max: 2, applicationName: 'propsquare-worker-pool-test' });
  small.on('error', () => undefined);
}, 300_000);
afterAll(async () => {
  await small?.end().catch(() => undefined);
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
    units: [flat(unit, ids.next(), TYPE, 'P-101')],
    occupants: { [unit]: member },
    members: [{ id: member, name: 'Pool Test', status: 'active' }],
  };
  await seedBilling(db, { tenantId, propertyId, invoiceDay: 1, runMode: 'wait_for_approval', units: [unit] });
  const clock = new FixedClock(NOW);
  const actor: Actor = {
    userId: ids.next(),
    sessionId: ids.next(),
    isPlatformAdmin: false,
    activeTenantId: tenantId,
    activePropertyId: propertyId,
    grants: [{ role: 'TENANT_ADMIN', tenantId, propertyId: null }],
  };
  const meta = { requestId: 'fix2-pool', ip: null, userAgent: null };
  const deps = receivablesDepsFor(db, clock, fakeParties([fp]));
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
  const out = (
    await db.superPool.query(
      `SELECT id, tenant_id, property_id, aggregate_id, type, payload, occurred_at, traceparent
         FROM receivables.outbox_event WHERE type = $1 AND property_id = $2 ORDER BY id LIMIT 1`,
      [INVOICE_POSTED_V1, propertyId],
    )
  ).rows[0]!;
  const event: EventEnvelope = {
    id: out.id,
    type: out.type,
    occurredAt: new Date(out.occurred_at).toISOString(),
    tenantId: out.tenant_id,
    propertyId: out.property_id,
    aggregateId: out.aggregate_id,
    payload: out.payload,
    traceparent: out.traceparent ?? null,
  };
  return { tenantId, propertyId, invoiceId: row.id, event, clock };
}

describe('BIL-07 / CLAUDE.md 9 F5 rework: renders hold no pooled connection', () => {
  it('BIL-07: with the runtime pool smaller than the render concurrency, an unrelated query answers while renders are in progress, and six deliveries render once', async () => {
    const t = await tenantWithInvoice();
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const renderer = {
      renderInvoice: async () => {
        calls += 1;
        await gate;
        return PDF;
      },
    };
    const deps = receivablesDepsFor({ ...db, appPool: small }, t.clock, fakeParties([]));
    const documents = new InvoiceDocumentService({
      uow: deps.uow,
      objects: objects.store,
      renderer,
      clock: t.clock,
      ids: deps.ids,
    });
    const handler = new InvoicePdfHandler({ service: documents, log: () => undefined });
    const deliveries = Array.from({ length: 6 }, () => handler.handle(t.event));
    // Wait until the first render is in progress (bounded).
    for (let i = 0; i < 200 && calls === 0; i += 1) await new Promise((r) => setTimeout(r, 25));
    expect(calls, 'a render started').toBe(1);

    const probe = await Promise.race([
      small.query('SELECT 1 AS one').then(() => 'answered' as const),
      new Promise<'starved'>((r) => setTimeout(() => r('starved'), 1500)),
    ]);
    expect(probe, 'the pool must not be held by a render (M4)').toBe('answered');

    release();
    await Promise.all(deliveries);
    expect(calls, 'six deliveries of one event render once').toBe(1);
    const key = (
      await db.superPool.query<{ pdf_key: string | null }>(`SELECT pdf_key FROM receivables.invoice WHERE id = $1`, [
        t.invoiceId,
      ])
    ).rows[0]!.pdf_key;
    expect(key).toBe(invoicePdfKey(t.tenantId, t.propertyId, t.invoiceId));
  }, 60_000);
});
