import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import {
  InvoiceDocumentService,
  InvoiceService,
  StatementExportService,
  invoicePdfKey,
  statementPdfKey,
} from '@propsquare/application-receivables';
import { RENDER_QUEUE } from '@propsquare/contracts';
import { redisConnectionFromUrl, relayOutboxBatch, UuidV7Generator, type AlertSink } from '@propsquare/platform';
import { FixedClock, type Actor } from '@propsquare/shared-kernel';
import { Queue, Worker, type Job } from 'bullmq';
import { extractText, getDocumentProxy } from 'unpdf';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChromiumInvoicePdfRenderer } from '../src/composition/invoice-pdf';
import { ChromiumPdfRenderer } from '../src/composition/pdf-renderer';
import { FanOutPublisher, RenderQueuePublisher, bullMqRenderAdder, renderJobOptions } from '../src/render/publisher';
import { renderDeadLetterOnFailed, renderProcessor } from '../src/render/processor';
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
 * I5 slice 0 fix F8 (architect m3 and integration gaps, BIL-07, BIL-13, ADR-0006, BR-COM-04): on real PostgreSQL, Redis and the
 * Compose object store, with the real BullMQ queue and worker.
 *  1. A statement export is requested, relayed from the outbox into the render queue, rendered by the real PDF renderer, and its
 *     signed link fetches it.
 *  2. A render that finds the render lease held is really delayed (BullMQ moveToDelayed and DelayedError) and runs after the lease
 *     is released, spending no attempt while it waits.
 *  3. (F3) A job whose lock is lost past the stall limit ends failed and is dead-lettered once, with one alert.
 */
let db: WorkerDb;
let objects: WorkerObjectStore;
let redis: StartedRedisContainer;
const ids = new UuidV7Generator();
const TYPE = ids.next();
const KOLKATA_FIRST = new Date('2026-11-30T19:00:00Z');
const FROM = '2026-12-01';
const TO = '2026-12-31';
const PDF = Buffer.from('%PDF-1.4\n% f8\n%%EOF\n', 'latin1');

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

const alerts: Array<{ name: string; context: Readonly<Record<string, unknown>> }> = [];
const sink: AlertSink = { alert: (name, context) => void alerts.push({ name, context }) };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(
  what: string,
  probe: () => Promise<T | null | false | undefined>,
  timeoutMs = 60_000,
): Promise<T> {
  const started = Date.now();
  for (;;) {
    const v = await probe();
    if (v) return v;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

async function pdfText(bytes: Uint8Array): Promise<string> {
  const doc = await getDocumentProxy(new Uint8Array(bytes));
  const { text } = await extractText(doc, { mergePages: true });
  return text.replace(/\s+/g, ' ');
}

/** One unit with one levy of Rs 70.00 (its account carries the ledger), and the staff actor that may read it. */
async function unitAccount() {
  const tenantId = ids.next();
  const propertyId = ids.next();
  const unit = ids.next();
  const member = ids.next();
  const fp: FakeProperty = {
    tenantId,
    propertyId,
    timezone: 'Asia/Kolkata',
    units: [flat(unit, ids.next(), TYPE, 'F8-101')],
    occupants: { [unit]: member },
    members: [{ id: member, name: 'Fixture Member', status: 'active' }],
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
  const meta = { requestId: 'f8', ip: null, userAgent: null };
  const created = await new InvoiceService(deps).create(
    actor,
    propertyId,
    { target: { unitId: unit }, lines: [{ description: 'Levy', hsnSac: null, taxRateBp: 0, amountMinor: 7000 }] },
    { key: ids.next(), requestHash: ids.next() },
    meta,
  );
  expect(created.ok, JSON.stringify(created)).toBe(true);
  const row = (
    await db.superPool.query<{ id: string; account_id: string }>(
      `SELECT id, account_id FROM receivables.invoice WHERE property_id = $1`,
      [propertyId],
    )
  ).rows[0]!;
  return { tenantId, propertyId, invoiceId: row.id, accountId: row.account_id, actor, meta, deps };
}

/** Relays the receivables outbox into the render queue, as the worker's relay does. */
async function relay(queue: Queue): Promise<void> {
  const fanOut = new FanOutPublisher([
    { publish: async () => undefined },
    new RenderQueuePublisher(bullMqRenderAdder(queue)),
  ]);
  const result = await relayOutboxBatch(db.systemPool, 'receivables', fanOut, { batchSize: 100 });
  expect(result.error).toBeUndefined();
}

function queueFor(): { queue: Queue; connect: () => ReturnType<typeof redisConnectionFromUrl> } {
  const connect = () => redisConnectionFromUrl(redis.getConnectionUrl());
  return { queue: new Queue(RENDER_QUEUE, { connection: connect(), defaultJobOptions: renderJobOptions() }), connect };
}

describe('BIL-13 / BIL-07 F8 statement export through the render queue, end to end', () => {
  it('BIL-13 (F8): a statement export is rendered by the queue with the real renderer, and its signed link fetches the PDF', async () => {
    const p = await unitAccount();
    const renderer = new ChromiumInvoicePdfRenderer(new ChromiumPdfRenderer(), TEST_WEB_BASE_URL);
    const statements = new StatementExportService(p.deps, {
      objects: objects.store,
      renderer: { renderStatement: (snapshot) => renderer.renderStatement(snapshot) },
      linkSeconds: 300,
    });
    const created = await statements.request(
      p.actor,
      p.propertyId,
      p.accountId,
      { from: FROM, to: TO },
      { key: ids.next(), requestHash: 'f8-statement' },
      p.meta,
    );
    expect(created.ok, JSON.stringify(created)).toBe(true);
    if (!created.ok) return;
    const exportId = created.value.body.id;
    const { queue, connect } = queueFor();
    const logs: Record<string, unknown>[] = [];
    // The relay also carries the invoice.posted event of the fixture's levy: it renders with the real renderer too, so no job fails.
    const invoices = new InvoiceDocumentService({
      uow: p.deps.uow,
      objects: objects.store,
      renderer: { renderInvoice: (snapshot) => renderer.renderInvoice(snapshot) },
      clock: new FixedClock(KOLKATA_FIRST),
      ids,
    });
    const worker = new Worker(RENDER_QUEUE, renderProcessor({ invoices, statements, log: (l) => logs.push(l) }), {
      connection: connect(),
      concurrency: 1,
    });
    try {
      await queue.obliterate({ force: true });
      await relay(queue);
      await until('statement rendered', async () => {
        const r = await db.superPool.query(
          `SELECT 1 FROM receivables.statement_export WHERE id = $1 AND state = 'rendered'`,
          [exportId],
        );
        return r.rowCount === 1;
      });
      const key = statementPdfKey(p.tenantId, p.propertyId, exportId);
      const row = (
        await db.superPool.query<{ pdf_key: string | null }>(
          `SELECT pdf_key FROM receivables.statement_export WHERE id = $1`,
          [exportId],
        )
      ).rows[0]!;
      expect(row.pdf_key).toBe(key);
      const bytes = await objects.store.read(key);
      expect(bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      const text = await pdfText(bytes);
      expect(text).toContain('70.00');
      expect(text).toContain(FROM);
      expect(logs.filter((l) => l.kind === 'statement').map((l) => l.outcome)).toEqual(['rendered']);
      expect(JSON.stringify(logs)).not.toContain(exportId + '/');
      const got = await statements.get(p.actor, p.propertyId, p.accountId, exportId, p.meta);
      expect(got.ok, JSON.stringify(got)).toBe(true);
      if (!got.ok) return;
      const res = await fetch(got.value.url!);
      expect(res.status).toBe(200);
      const jobs = (await queue.getJobs(['completed', 'failed', 'delayed', 'waiting'])).filter(
        (j) => j.data.tenantId === p.tenantId,
      );
      expect(jobs.filter((j) => j.data.kind === 'statement')).toHaveLength(1);
      expect(jobs.every((j) => j.attemptsMade === 1)).toBe(true);
    } finally {
      await worker.close();
      await queue.close();
      await renderer.close();
    }
  });
});

describe('BIL-07 / ADR-0006 F8 a render that finds the lease held is really delayed and runs after release', () => {
  it('BIL-07 (F8): the delayed job spends no attempt, is not failed, and completes after the lease is released', async () => {
    const p = await unitAccount();
    let renders = 0;
    let enter!: () => void;
    const entered = new Promise<void>((r) => (enter = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const invoices = new InvoiceDocumentService({
      uow: p.deps.uow,
      objects: objects.store,
      renderer: {
        renderInvoice: async () => {
          renders += 1;
          enter();
          await gate;
          return PDF;
        },
      },
      clock: new FixedClock(KOLKATA_FIRST),
      ids,
    });
    const { queue, connect } = queueFor();
    await queue.obliterate({ force: true });
    const worker = new Worker(RENDER_QUEUE, renderProcessor({ invoices, log: () => undefined, busyDelayMs: 300 }), {
      connection: connect(),
      concurrency: 2,
    });
    const eventA = ids.next();
    const eventB = ids.next();
    const data = (eventId: string) => ({
      kind: 'invoice_posted',
      tenantId: p.tenantId,
      propertyId: p.propertyId,
      subjectId: p.invoiceId,
      eventId,
    });
    try {
      await queue.add('invoice_posted', data(eventA), { jobId: eventA });
      await entered;
      await queue.add('invoice_posted', data(eventB), { jobId: eventB });
      const delayed = await until('B delayed by the held lease', async () => {
        const j = await queue.getJob(eventB);
        return j && (await j.getState()) === 'delayed' ? j : undefined;
      });
      expect(renders, 'B does not render while A holds the lease').toBe(1);
      expect(delayed.attemptsMade, 'a lease wait spends no attempt').toBe(0);
      release();
      await until(
        'B completed after release',
        async () => {
          const j = await queue.getJob(eventB);
          return j && (await j.getState()) === 'completed';
        },
        30_000,
      );
      const finished = (await queue.getJob(eventB)) as Job;
      expect(finished.attemptsMade).toBe(1);
      expect(renders).toBe(2);
      expect(await objects.store.read(invoicePdfKey(p.tenantId, p.propertyId, p.invoiceId))).toBeInstanceOf(Buffer);
      expect(alerts.filter((a) => a.context.jobId === eventB)).toHaveLength(0);
    } finally {
      release();
      await worker.close();
      await queue.close();
    }
  });
});

describe('BR-COM-04 / NFR-13 F8 (F3) a stalled job that ends failed is dead-lettered once', () => {
  it('BR-COM-04 (F8): a job whose lock is lost past the stall limit ends failed; one dead letter and one alert; it is not run again', async () => {
    const p = await unitAccount();
    const { queue, connect } = queueFor();
    await queue.obliterate({ force: true });
    const eventId = ids.next();
    let calls = 0;
    let enter!: () => void;
    const entered = new Promise<void>((r) => (enter = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const worker = new Worker(
      RENDER_QUEUE,
      async () => {
        calls += 1;
        enter();
        await gate;
      },
      // A second slot is needed: the first is still held by the blocked processor, and the stalled job is failed when it is fetched again.
      { connection: connect(), concurrency: 2, maxStalledCount: 0, stalledInterval: 300, lockDuration: 2_000 },
    );
    worker.on('failed', renderDeadLetterOnFailed({ systemPool: db.systemPool, ids, alerts: sink }));
    try {
      await queue.add(
        'invoice_posted',
        {
          kind: 'invoice_posted',
          tenantId: p.tenantId,
          propertyId: p.propertyId,
          subjectId: p.invoiceId,
          eventId,
        },
        { jobId: eventId, attempts: 5 },
      );
      await entered;
      // The worker loses the job's lock while it is active: the stalled checker takes the job over.
      await (await queue.client).del(queue.toKey(`${eventId}:lock`));
      const letters = await until(
        'dead letter of the stalled job',
        async () => {
          const r = await db.systemPool.query<{ error: string; attempts: number }>(
            `SELECT error, attempts FROM platform.dead_letter WHERE queue = $1 AND job_id = $2`,
            [RENDER_QUEUE, eventId],
          );
          return r.rows.length === 1 ? r.rows : undefined;
        },
        30_000,
      );
      expect(letters[0]!.error).toContain('stalled');
      const job = await queue.getJob(eventId);
      expect(await job?.getState()).toBe('failed');
      expect(alerts.filter((a) => a.name === 'job_dead_lettered' && a.context.jobId === eventId)).toHaveLength(1);
      expect(calls, 'the stalled job is not run again once it has ended failed').toBe(1);
    } finally {
      release();
      await worker.close();
      await queue.close();
    }
  });
});
