import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import {
  InvoiceDocumentService,
  StatementExportService,
  invoicePdfKey,
  statementPdfKey,
} from '@propsquare/application-receivables';
import { INVOICE_CANCELLED_V1, INVOICE_POSTED_V1, STATEMENT_REQUESTED_V1 } from '@propsquare/contracts';
import { relayOutboxBatch } from '@propsquare/platform';
import { FixedClock } from '@propsquare/shared-kernel';
import type { Queue } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChromiumInvoicePdfRenderer } from '../src/composition/invoice-pdf';
import { ChromiumPdfRenderer } from '../src/composition/pdf-renderer';
import { FanOutPublisher, RenderQueuePublisher, bullMqRenderAdder } from '../src/render/publisher';
import { renderProcessor } from '../src/render/processor';
import { startWorkerDb, type WorkerDb } from './support/db';
import { startObjectStore, type WorkerObjectStore } from './support/object-store';
import { TEST_WEB_BASE_URL } from './support/receivables';
import {
  cancelInvoice,
  newTenant,
  NOW,
  pdfText,
  postInvoiceOn,
  queueAndWorkers,
  requestStatement,
  sleep,
  until,
  type Tenant,
} from './receivables-qa-i5s0-support';

/**
 * QA probes of I5 slice 0 (BIL-07, BIL-13, OQ-93, ADR-0006, CLAUDE.md sections 9 and 11): every event that rendered a document in
 * I4 reaches the render queue once and stores one object; duplicate and racing relays and a Redis flush lose and double nothing;
 * concurrent posted and cancelled renders end on the cancelled PDF. Real PostgreSQL, Redis, SeaweedFS and Chromium.
 */
let db: WorkerDb;
let objects: WorkerObjectStore;
let redis: StartedRedisContainer;
let chromium: ChromiumInvoicePdfRenderer;

beforeAll(async () => {
  db = await startWorkerDb();
  objects = await startObjectStore();
  redis = await new RedisContainer('redis:7-alpine').start();
  chromium = new ChromiumInvoicePdfRenderer(new ChromiumPdfRenderer(), TEST_WEB_BASE_URL);
}, 300_000);
afterAll(async () => {
  await chromium?.close();
  await redis?.stop();
  await objects?.stop();
  await db?.stop();
});

/** What the processors did: renders by kind, and the puts by key (a spy on the real S3 store). */
function probe() {
  const renders = { invoice: 0, statement: 0 };
  const puts = new Map<string, number>();
  const gate: { entered: (() => void) | null; hold: Promise<void> | null } = { entered: null, hold: null };
  const store = {
    putObject: async (key: string, body: Buffer, type: 'application/pdf') => {
      puts.set(key, (puts.get(key) ?? 0) + 1);
      await objects.store.putObject(key, body, type);
    },
    presignGet: objects.store.presignGet.bind(objects.store),
  };
  const logs: Record<string, unknown>[] = [];
  const processorFor = (t: Tenant) => {
    const clock = new FixedClock(NOW);
    const invoices = new InvoiceDocumentService({
      uow: t.deps.uow,
      objects: store,
      renderer: {
        renderInvoice: async (snapshot) => {
          renders.invoice += 1;
          if (gate.hold && !snapshot.cancelled) {
            gate.entered?.();
            await gate.hold;
          }
          return chromium.renderInvoice(snapshot);
        },
      },
      clock,
      ids: t.deps.ids,
    });
    const statements = new StatementExportService(t.deps, {
      objects: store,
      renderer: {
        renderStatement: async (snapshot) => {
          renders.statement += 1;
          return chromium.renderStatement(snapshot);
        },
      },
      linkSeconds: 300,
    });
    return renderProcessor({ invoices, statements, log: (l) => logs.push(l), busyDelayMs: 200 });
  };
  return { renders, puts, gate, logs, processorFor };
}

async function relay(queue: Queue): Promise<number> {
  const fan = new FanOutPublisher([
    { publish: async () => undefined },
    new RenderQueuePublisher(bullMqRenderAdder(queue)),
  ]);
  const r = await relayOutboxBatch(db.systemPool, 'receivables', fan, { batchSize: 100 });
  expect(r.error).toBeUndefined();
  return r.published;
}

const pdfKey = async (invoiceId: string) =>
  (
    await db.superPool.query<{ pdf_key: string | null }>(`SELECT pdf_key FROM receivables.invoice WHERE id = $1`, [
      invoiceId,
    ])
  ).rows[0]!.pdf_key;
const inboxRows = async (consumer: string, propertyId: string) =>
  Number(
    (
      await db.superPool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM receivables.inbox_event i WHERE consumer = $1 AND event_id IN
           (SELECT id FROM receivables.outbox_event WHERE property_id = $2)`,
        [consumer, propertyId],
      )
    ).rows[0]!.n,
  );
const outboxIds = async (propertyId: string, type: string) =>
  (
    await db.superPool.query<{ id: string }>(
      `SELECT id FROM receivables.outbox_event WHERE property_id = $1 AND type = $2`,
      [propertyId, type],
    )
  ).rows.map((r) => r.id);
const republish = (propertyId: string) =>
  db.superPool.query(`UPDATE receivables.outbox_event SET published_at = NULL WHERE property_id = $1`, [propertyId]);

describe('BIL-07 / BIL-13 / OQ-93 probe 1: every I4 render event reaches the queue once and stores one object', () => {
  it('BIL-07 / BIL-13 / OQ-93: posted, cancelled and statement events each make one job, one render, one object key; the cancelled PDF carries CANCELLED', async () => {
    const t = await newTenant(db);
    const p = probe();
    const q = queueAndWorkers(redis.getConnectionUrl(), [p.processorFor(t)]);
    try {
      const inv = await postInvoiceOn(db, t);
      await relay(q.queue);
      await until('posted render', () => pdfKey(inv.id));
      const key = invoicePdfKey(t.tenantId, t.propertyId, inv.id);
      expect(await pdfKey(inv.id)).toBe(key);
      const before = await pdfText(await objects.store.read(key));
      expect(before).toContain(inv.number);
      expect(before).not.toContain('CANCELLED');

      await cancelInvoice(t, inv.id, inv.version);
      await relay(q.queue);
      await until(
        'cancelled render',
        async () => (await inboxRows('receivables.invoice-cancel-renderer', t.propertyId)) === 1,
      );
      const after = await pdfText(await objects.store.read(key));
      expect(after, 'OQ-93: the re-render carries the CANCELLED mark').toContain('CANCELLED');
      expect(after).toContain(inv.number);

      const exportId = await requestStatement(t, inv.account_id);
      await relay(q.queue);
      await until('statement render', async () => {
        const r = await db.superPool.query(
          `SELECT 1 FROM receivables.statement_export WHERE id = $1 AND state = 'rendered'`,
          [exportId],
        );
        return r.rowCount === 1;
      });

      // Once per event: three render jobs, jobId = event id, no job for any other outbox row.
      const eventIds = [
        ...(await outboxIds(t.propertyId, INVOICE_POSTED_V1)),
        ...(await outboxIds(t.propertyId, INVOICE_CANCELLED_V1)),
        ...(await outboxIds(t.propertyId, STATEMENT_REQUESTED_V1)),
      ];
      expect(eventIds).toHaveLength(3);
      const jobs = await q.queue.getJobs(['completed', 'failed', 'waiting', 'active', 'delayed']);
      const mine = jobs.filter((j) => j.data.tenantId === t.tenantId);
      expect(mine.map((j) => j.id).sort()).toEqual([...eventIds].sort());
      expect(mine.every((j) => j.attemptsMade === 1)).toBe(true);
      expect(p.renders).toEqual({ invoice: 2, statement: 1 });
      // One stored object per document: the invoice key (posted then re-rendered, same key) and the statement key.
      const keys = [...p.puts.keys()].filter((k) => k.includes(t.tenantId));
      expect(keys.sort()).toEqual([key, statementPdfKey(t.tenantId, t.propertyId, exportId)].sort());
      expect(p.puts.get(key)).toBe(2);

      // Everything re-relayed: nothing renders again, nothing is written again.
      await republish(t.propertyId);
      await relay(q.queue);
      await sleep(2500);
      expect(p.renders).toEqual({ invoice: 2, statement: 1 });
      expect(p.puts.get(key)).toBe(2);
      expect(await inboxRows('receivables.invoice-pdf-renderer', t.propertyId)).toBe(1);
      expect(await inboxRows('receivables.invoice-cancel-renderer', t.propertyId)).toBe(1);
      expect(await inboxRows('receivables.statement-renderer', t.propertyId)).toBe(1);
    } finally {
      await q.stop();
    }
  });
});

describe('BIL-07 / ADR-0006 probe 2: duplicate relay, racing relays, Redis flush', () => {
  it('BIL-07 / ADR-0006: the same outbox row re-relayed while its job is still running adds no second job and renders once', async () => {
    const t = await newTenant(db);
    const p = probe();
    let release!: () => void;
    p.gate.hold = new Promise((r) => (release = r));
    const entered = new Promise<void>((r) => (p.gate.entered = r));
    const q = queueAndWorkers(redis.getConnectionUrl(), [p.processorFor(t)]);
    try {
      const inv = await postInvoiceOn(db, t);
      await relay(q.queue);
      await entered;
      await republish(t.propertyId);
      await relay(q.queue);
      await relay(q.queue);
      release();
      await until('render', () => pdfKey(inv.id));
      await sleep(1500);
      expect(p.renders.invoice).toBe(1);
      expect(p.puts.get(invoicePdfKey(t.tenantId, t.propertyId, inv.id))).toBe(1);
    } finally {
      release();
      await q.stop();
    }
  });

  it('BIL-07 / ADR-0006: two relays racing over the same outbox with two workers render each invoice once and publish each row once', async () => {
    const tenants = await Promise.all([newTenant(db), newTenant(db), newTenant(db), newTenant(db)]);
    const p = probe();
    const a = queueAndWorkers(redis.getConnectionUrl(), [p.processorFor(tenants[0]!), p.processorFor(tenants[1]!)]);
    const b = queueAndWorkers(redis.getConnectionUrl(), [p.processorFor(tenants[2]!), p.processorFor(tenants[3]!)]);
    try {
      const invs = [];
      for (const t of tenants) invs.push(await postInvoiceOn(db, t));
      // A worker's services are built on one tenant's deps, but the unit of work opens the RLS scope of each job's tenant.
      const results = await Promise.all([relay(a.queue), relay(b.queue)]);
      expect(results[0]! + results[1]!, 'each outbox row is published exactly once between the two relays').toBe(4);
      await Promise.all(invs.map((i) => until(`render ${i.id}`, () => pdfKey(i.id))));
      await sleep(1500);
      expect(p.renders.invoice).toBe(4);
      for (const [i, t] of tenants.entries())
        expect(p.puts.get(invoicePdfKey(t.tenantId, t.propertyId, invs[i]!.id))).toBe(1);
    } finally {
      await a.stop();
      await b.stop();
    }
  });

  it('BIL-07 / ADR-0006 / CLAUDE.md 9: a Redis flush after the relay loses the job, and a re-relay of the outbox renders once, not twice', async () => {
    const t = await newTenant(db);
    const p = probe();
    const inv = await postInvoiceOn(db, t);
    const idle = queueAndWorkers(redis.getConnectionUrl(), []);
    try {
      await relay(idle.queue);
    } finally {
      await idle.stop();
    }
    await redis.executeCliCmd('flushall');
    const q = queueAndWorkers(redis.getConnectionUrl(), [p.processorFor(t)]);
    try {
      await sleep(1500);
      expect(await pdfKey(inv.id), 'the flushed job is gone: only the outbox can bring it back').toBeNull();
      await republish(t.propertyId);
      await relay(q.queue);
      await until('render after re-relay', () => pdfKey(inv.id));
      expect(p.renders.invoice).toBe(1);

      // A second flush after the work is done, and a second re-relay: the inbox stops a second render.
      await q.stop();
      await redis.executeCliCmd('flushall');
      const q2 = queueAndWorkers(redis.getConnectionUrl(), [p.processorFor(t)]);
      try {
        await republish(t.propertyId);
        await relay(q2.queue);
        await sleep(2500);
        expect(p.renders.invoice).toBe(1);
        expect(p.puts.get(invoicePdfKey(t.tenantId, t.propertyId, inv.id))).toBe(1);
      } finally {
        await q2.stop();
      }
    } finally {
      await q.stop().catch(() => undefined);
    }
  });
});

describe('BIL-07 / OQ-93 probe 4: posted and cancelled jobs of one invoice at once end on the cancelled PDF', () => {
  it('OQ-93: a posted render holding a stale (uncancelled) snapshot while the cancelled job arrives: the final stored PDF is the cancelled one', async () => {
    const t = await newTenant(db);
    const p = probe();
    let release!: () => void;
    p.gate.hold = new Promise((r) => (release = r));
    const entered = new Promise<void>((r) => (p.gate.entered = r));
    const q = queueAndWorkers(redis.getConnectionUrl(), [p.processorFor(t), p.processorFor(t)]);
    try {
      const inv = await postInvoiceOn(db, t);
      await relay(q.queue);
      await entered;
      await cancelInvoice(t, inv.id, inv.version);
      await relay(q.queue);
      await sleep(1200); // the cancelled job is delayed while the lease is held
      release();
      await until(
        'cancelled render',
        async () => (await inboxRows('receivables.invoice-cancel-renderer', t.propertyId)) === 1,
      );
      await sleep(500);
      const text = await pdfText(await objects.store.read(invoicePdfKey(t.tenantId, t.propertyId, inv.id)));
      expect(text).toContain('CANCELLED');
      expect(await inboxRows('receivables.invoice-pdf-renderer', t.propertyId)).toBe(1);
    } finally {
      release();
      await q.stop();
    }
  });

  it('OQ-93: the cancelled job running before the posted job (reverse delivery order) still leaves the cancelled PDF', async () => {
    const t = await newTenant(db);
    const p = probe();
    const q = queueAndWorkers(redis.getConnectionUrl(), [p.processorFor(t), p.processorFor(t)]);
    try {
      const inv = await postInvoiceOn(db, t);
      await cancelInvoice(t, inv.id, inv.version);
      const [posted] = await outboxIds(t.propertyId, INVOICE_POSTED_V1);
      const [cancelled] = await outboxIds(t.propertyId, INVOICE_CANCELLED_V1);
      const base = { tenantId: t.tenantId, propertyId: t.propertyId, subjectId: inv.id };
      await q.queue.add(
        'invoice_cancelled',
        { ...base, kind: 'invoice_cancelled', eventId: cancelled },
        { jobId: cancelled },
      );
      await q.queue.add('invoice_posted', { ...base, kind: 'invoice_posted', eventId: posted }, { jobId: posted });
      await until('both consumed', async () => {
        const a = await inboxRows('receivables.invoice-cancel-renderer', t.propertyId);
        const b = await inboxRows('receivables.invoice-pdf-renderer', t.propertyId);
        return a === 1 && b === 1;
      });
      await sleep(500);
      const text = await pdfText(await objects.store.read(invoicePdfKey(t.tenantId, t.propertyId, inv.id)));
      expect(text).toContain('CANCELLED');
    } finally {
      await q.stop();
    }
  });
});
