import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import { InvoiceDocumentService, InvoiceService, invoicePdfKey } from '@propsquare/application-receivables';
import { INVOICE_POSTED_V1, RENDER_QUEUE } from '@propsquare/contracts';
import { FanOutPublisher, RenderQueuePublisher, bullMqRenderAdder, renderJobOptions } from '../src/render/publisher';
import { renderDeadLetterOnFailed, renderProcessor } from '../src/render/processor';
import { redisConnectionFromUrl, relayOutboxBatch, UuidV7Generator, type AlertSink } from '@propsquare/platform';
import { FixedClock, type Actor } from '@propsquare/shared-kernel';
import { Queue, Worker } from 'bullmq';
import { extractText, getDocumentProxy } from 'unpdf';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChromiumInvoicePdfRenderer } from '../src/composition/invoice-pdf';
import { ChromiumPdfRenderer } from '../src/composition/pdf-renderer';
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
 * I5 slice 0 (BIL-07, ADR-0006, CLAUDE.md section 9): an invoice PDF is rendered through the dedicated render queue, on real
 * PostgreSQL, real Redis and the Compose object store. The job is enqueued by the outbox relay from the posting's own outbox
 * row. The proofs: the PDF is rendered through the queue; a duplicate event renders once; a crash mid-render is retried by the
 * queue; a job naming another tenant's invoice renders nothing and is logged. The render latency is logged for RCT-01.
 */
let db: WorkerDb;
let objects: WorkerObjectStore;
let redis: StartedRedisContainer;
const ids = new UuidV7Generator();
const TYPE = ids.next();
const KOLKATA_FIRST = new Date('2026-11-30T19:00:00Z');
const RENDER_CONSUMER = 'receivables.invoice-pdf-renderer';

const alerts: Array<{ name: string; context: Readonly<Record<string, unknown>> }> = [];
const sink: AlertSink = {
  alert(name, context) {
    alerts.push({ name, context });
  },
};

beforeAll(async () => {
  db = await startWorkerDb();
  objects = await startObjectStore();
  redis = await new RedisContainer('redis:7-alpine').start();
}, 300_000);

afterAll(async () => {
  await redis?.stop();
  await objects?.stop();
  await db?.stop();
});

async function pdfText(bytes: Uint8Array): Promise<string> {
  const doc = await getDocumentProxy(new Uint8Array(bytes));
  const { text } = await extractText(doc, { mergePages: true });
  return text.replace(/\s+/g, ' ');
}

/** A property with one occupied unit and one ad-hoc invoice posted on it; the posting writes its outbox row. */
async function postInvoice() {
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
  const created = await new InvoiceService(deps).create(
    actor,
    propertyId,
    { target: { unitId: unit }, lines: [{ description: 'Levy', hsnSac: null, taxRateBp: 0, amountMinor: 7000 }] },
    { key: ids.next(), requestHash: ids.next() },
    { requestId: 'render1', ip: null, userAgent: null },
  );
  expect(created.ok, JSON.stringify(created)).toBe(true);
  const row = (
    await db.superPool.query<{ id: string; number: string }>(
      `SELECT id, number FROM receivables.invoice WHERE property_id = $1`,
      [propertyId],
    )
  ).rows[0]!;
  return { tenantId, propertyId, invoiceId: row.id, number: row.number, deps };
}

/** Relays the receivables outbox through the render fan-out, as the worker's relay does (the domain publish is a stub here). */
async function relayThroughRenderQueue(queue: Queue): Promise<void> {
  const fanOut = new FanOutPublisher([
    { publish: async () => undefined },
    new RenderQueuePublisher(bullMqRenderAdder(queue)),
  ]);
  const result = await relayOutboxBatch(db.systemPool, 'receivables', fanOut, { batchSize: 100 });
  expect(result.error).toBeUndefined();
}

/** The processor under test, with the real invoice service and a renderer that may be told to fail once (a crash). */
function processorFor(
  deps: ReturnType<typeof receivablesDepsFor>,
  renderer: ChromiumInvoicePdfRenderer,
  counters: { renders: number; failNext: boolean },
  logs: Record<string, unknown>[],
) {
  const documents = new InvoiceDocumentService({
    uow: deps.uow,
    objects: objects.store,
    renderer: {
      renderInvoice: async (snapshot) => {
        counters.renders += 1;
        if (counters.failNext) {
          counters.failNext = false;
          throw new Error('the renderer crashed mid-render');
        }
        return renderer.renderInvoice(snapshot);
      },
    },
    clock: new FixedClock(KOLKATA_FIRST),
    ids: deps.ids,
  });
  return renderProcessor({ invoices: documents, log: (line) => logs.push(line) });
}

async function startQueue(processor: ReturnType<typeof processorFor>) {
  const connection = redisConnectionFromUrl(redis.getConnectionUrl());
  const queue = new Queue(RENDER_QUEUE, { connection, defaultJobOptions: renderJobOptions() });
  const worker = new Worker(RENDER_QUEUE, processor, { connection, concurrency: 1 });
  return {
    queue,
    worker,
    stop: async () => {
      await worker.close();
      await queue.close();
    },
  };
}

async function waitForRender(invoiceId: string, timeoutMs = 60_000): Promise<string> {
  const started = Date.now();
  for (;;) {
    const row = (
      await db.superPool.query<{ pdf_key: string | null }>(`SELECT pdf_key FROM receivables.invoice WHERE id = $1`, [
        invoiceId,
      ])
    ).rows[0]!;
    if (row.pdf_key) return row.pdf_key;
    if (Date.now() - started > timeoutMs) throw new Error(`invoice ${invoiceId} was not rendered in time`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe('BIL-07 invoice PDF through the dedicated render queue (ADR-0006)', () => {
  it('BIL-07: an invoice.posted.v1 relayed from the outbox is rendered by the queue to its UUID key, and the render latency is logged', async () => {
    const p = await postInvoice();
    const renderer = new ChromiumInvoicePdfRenderer(new ChromiumPdfRenderer(), TEST_WEB_BASE_URL);
    const counters = { renders: 0, failNext: false };
    const logs: Record<string, unknown>[] = [];
    const q = await startQueue(processorFor(p.deps, renderer, counters, logs));
    try {
      const started = Date.now();
      await relayThroughRenderQueue(q.queue);
      const key = await waitForRender(p.invoiceId);
      const latencyMs = Date.now() - started;
      console.log(`RCT-01 invoice render latency through the queue (local, ms): ${latencyMs}`);
      expect(key).toBe(invoicePdfKey(p.tenantId, p.propertyId, p.invoiceId));
      expect(counters.renders).toBe(1);
      const text = await pdfText(await objects.store.read(key));
      expect(text).toContain(p.number);
      expect(latencyMs).toBeLessThan(60_000);
      expect(logs).toEqual([expect.objectContaining({ invoiceId: p.invoiceId, outcome: 'rendered' })]);
      expect(JSON.stringify(logs)).not.toMatch(/INV\/|A-101|Asha Rao/);
    } finally {
      await renderer.close();
      await q.stop();
    }
  });

  it('BIL-07 / ADR-0006: the same outbox event re-relayed (Redis re-relay) renders once, the job id and the inbox dedupe it', async () => {
    const p = await postInvoice();
    const renderer = new ChromiumInvoicePdfRenderer(new ChromiumPdfRenderer(), TEST_WEB_BASE_URL);
    const counters = { renders: 0, failNext: false };
    const logs: Record<string, unknown>[] = [];
    const q = await startQueue(processorFor(p.deps, renderer, counters, logs));
    try {
      await relayThroughRenderQueue(q.queue);
      await waitForRender(p.invoiceId);
      // Mark the outbox row unpublished again and relay it a second time: the same job id is added again.
      await db.superPool.query(
        `UPDATE receivables.outbox_event SET published_at = NULL WHERE property_id = $1 AND type = $2`,
        [p.propertyId, INVOICE_POSTED_V1],
      );
      await relayThroughRenderQueue(q.queue);
      await new Promise((r) => setTimeout(r, 1500));
      expect(counters.renders).toBe(1);
      const inbox = await db.superPool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM receivables.inbox_event WHERE consumer = $1 AND event_id IN
           (SELECT id FROM receivables.outbox_event WHERE property_id = $2 AND type = $3)`,
        [RENDER_CONSUMER, p.propertyId, INVOICE_POSTED_V1],
      );
      expect(inbox.rows[0]!.n).toBe('1');
    } finally {
      await renderer.close();
      await q.stop();
    }
  });

  it('BIL-07 / ADR-0006: a render that crashes mid-render is retried by the queue and the PDF is stored on the retry', async () => {
    const p = await postInvoice();
    const renderer = new ChromiumInvoicePdfRenderer(new ChromiumPdfRenderer(), TEST_WEB_BASE_URL);
    const counters = { renders: 0, failNext: true };
    const logs: Record<string, unknown>[] = [];
    const q = await startQueue(processorFor(p.deps, renderer, counters, logs));
    try {
      await relayThroughRenderQueue(q.queue);
      await waitForRender(p.invoiceId);
      expect(counters.renders).toBe(2);
      const jobs = await q.queue.getJobs(['completed']);
      const job = jobs.find((j) => j.data.subjectId === p.invoiceId);
      // Two runs of the job: the crashed one (a failure) and the retry that stored the PDF.
      expect(job?.attemptsMade).toBe(2);
    } finally {
      await renderer.close();
      await q.stop();
    }
  });

  it('BIL-07 (@isolation): a job naming another tenant id for an invoice renders nothing, and the log carries ids and the outcome only', async () => {
    const owner = await postInvoice();
    const stranger = await postInvoice();
    const renderer = new ChromiumInvoicePdfRenderer(new ChromiumPdfRenderer(), TEST_WEB_BASE_URL);
    const counters = { renders: 0, failNext: false };
    const logs: Record<string, unknown>[] = [];
    const processor = processorFor(owner.deps, renderer, counters, logs);
    try {
      // The job is the owner's invoice under the stranger's tenant and property: RLS hides it, so nothing is rendered.
      await processor({
        data: {
          kind: 'invoice_posted',
          tenantId: stranger.tenantId,
          propertyId: stranger.propertyId,
          subjectId: owner.invoiceId,
          eventId: ids.next(),
        },
        moveToDelayed: async () => {
          throw new Error('a missing invoice must not be delayed');
        },
      });
      expect(counters.renders).toBe(0);
      const row = (
        await db.superPool.query<{ pdf_key: string | null }>(`SELECT pdf_key FROM receivables.invoice WHERE id = $1`, [
          owner.invoiceId,
        ])
      ).rows[0]!;
      expect(row.pdf_key).toBeNull();
      expect(logs).toEqual([expect.objectContaining({ msg: 'render job subject not found', outcome: 'not_found' })]);
      expect(JSON.stringify(logs)).not.toMatch(/INV\/|A-101|Asha Rao/);
    } finally {
      await renderer.close();
    }
  });

  it('BIL-07 / BR-COM-04 (NFR-13): a render job that exhausts its attempts is dead-lettered once, with the alert, and never dropped', async () => {
    const p = await postInvoice();
    const renderer = new ChromiumInvoicePdfRenderer(new ChromiumPdfRenderer(), TEST_WEB_BASE_URL);
    const counters = { renders: 0, failNext: true };
    const logs: Record<string, unknown>[] = [];
    const processor = processorFor(p.deps, renderer, counters, logs);
    const connection = redisConnectionFromUrl(redis.getConnectionUrl());
    const queue = new Queue(RENDER_QUEUE, { connection, defaultJobOptions: renderJobOptions() });
    const worker = new Worker(RENDER_QUEUE, processor, { connection, concurrency: 1 });
    const eventId = ids.next();
    worker.on('failed', renderDeadLetterOnFailed({ systemPool: db.systemPool, ids, alerts: sink }));
    try {
      await queue.add(
        'invoice_posted',
        { kind: 'invoice_posted', tenantId: p.tenantId, propertyId: p.propertyId, subjectId: p.invoiceId, eventId },
        { jobId: eventId, attempts: 1 },
      );
      await new Promise((r) => setTimeout(r, 3000));
      const letters = await db.systemPool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM platform.dead_letter WHERE queue = $1 AND job_id = $2`,
        [RENDER_QUEUE, eventId],
      );
      expect(letters.rows[0]!.n).toBe('1');
      expect(alerts.map((a) => a.name)).toContain('job_dead_lettered');
    } finally {
      await renderer.close();
      await worker.close();
      await queue.close();
    }
  });
});
