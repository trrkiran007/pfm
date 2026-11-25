import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import { InvoiceDocumentService, StatementExportService } from '@propsquare/application-receivables';
import { RENDER_QUEUE } from '@propsquare/contracts';
import { redisConnectionFromUrl, type AlertSink } from '@propsquare/platform';
import { FixedClock } from '@propsquare/shared-kernel';
import { Queue, Worker } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { renderDeadLetterOnFailed, renderProcessor } from '../src/render/processor';
import { renderJobOptions } from '../src/render/publisher';
import { startWorkerDb, type WorkerDb } from './support/db';
import { startObjectStore, type WorkerObjectStore } from './support/object-store';
import {
  ids,
  newTenant,
  NOW,
  PII,
  postInvoiceOn,
  requestStatement,
  sleep,
  until,
  type Tenant,
} from './receivables-qa-i5s0-support';

/**
 * QA probes of I5 slice 0 (BIL-07, BIL-13, ADR-0006, BR-COM-04, NFR-13, CLAUDE.md section 10): bad render jobs (malformed, another
 * tenant's, missing subject) render nothing and do not loop; a job that exhausts its attempts is dead-lettered once with one alert.
 * Real PostgreSQL, Redis and SeaweedFS; the PDF renderer is a counting stand-in because no job here may reach it.
 */
let db: WorkerDb;
let objects: WorkerObjectStore;
let redis: StartedRedisContainer;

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

const PDF = Buffer.from('%PDF-1.4\n% qa\n%%EOF\n', 'latin1');

function harness(t: Tenant, failRender = false) {
  const calls = { processor: 0, invoiceRenders: 0, statementRenders: 0 };
  const logs: Record<string, unknown>[] = [];
  const alerts: { name: string; context: Readonly<Record<string, unknown>> }[] = [];
  const sink: AlertSink = { alert: (name, context) => void alerts.push({ name, context }) };
  const invoices = new InvoiceDocumentService({
    uow: t.deps.uow,
    objects: objects.store,
    renderer: {
      renderInvoice: async () => {
        calls.invoiceRenders += 1;
        if (failRender) throw new Error('renderer crashed');
        return PDF;
      },
    },
    clock: new FixedClock(NOW),
    ids: t.deps.ids,
  });
  const statements = new StatementExportService(t.deps, {
    objects: objects.store,
    renderer: {
      renderStatement: async () => {
        calls.statementRenders += 1;
        return PDF;
      },
    },
    linkSeconds: 300,
  });
  const inner = renderProcessor({ invoices, statements, log: (l) => logs.push(l), busyDelayMs: 200 });
  const processor: typeof inner = (job, token) => {
    calls.processor += 1;
    return inner(job, token);
  };
  return { calls, logs, alerts, sink, processor };
}

function start(processor: ReturnType<typeof renderProcessor>, sink: AlertSink, opts = renderJobOptions()) {
  const connection = redisConnectionFromUrl(redis.getConnectionUrl());
  const queue = new Queue(RENDER_QUEUE, { connection, defaultJobOptions: opts });
  const worker = new Worker(RENDER_QUEUE, processor, {
    connection: redisConnectionFromUrl(redis.getConnectionUrl()),
    concurrency: 1,
  });
  worker.on('failed', renderDeadLetterOnFailed({ systemPool: db.systemPool, ids, alerts: sink }));
  return {
    queue,
    stop: async () => {
      await worker.close();
      await queue.close();
    },
  };
}

const deadLetters = async (jobId: string) =>
  (
    await db.systemPool.query<{ payload: unknown; error: string; attempts: number }>(
      `SELECT payload, error, attempts FROM platform.dead_letter WHERE queue = $1 AND job_id = $2`,
      [RENDER_QUEUE, jobId],
    )
  ).rows;
const pdfKey = async (invoiceId: string) =>
  (
    await db.superPool.query<{ pdf_key: string | null }>(`SELECT pdf_key FROM receivables.invoice WHERE id = $1`, [
      invoiceId,
    ])
  ).rows[0]!.pdf_key;
const PII_RE = new RegExp(`${PII.member}|${PII.unit}|INV/`);

describe('BIL-07 / ADR-0006 probe 3: malformed, foreign and missing-subject render jobs', () => {
  it('BIL-07 (@isolation): another tenant or property in the payload, for every kind, renders nothing, is not retried and logs ids only', async () => {
    const owner = await newTenant(db);
    const stranger = await newTenant(db);
    const inv = await postInvoiceOn(db, owner);
    const exportId = await requestStatement(owner, inv.account_id);
    const h = harness(owner);
    const consoleSpy = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error'), vi.spyOn(console, 'warn')];
    const q = start(h.processor, h.sink);
    try {
      const jobs = [
        // owner's ids under the stranger's tenant+property, then crossed tenant/property pairs
        ['invoice_posted', stranger.tenantId, stranger.propertyId, inv.id],
        ['invoice_cancelled', stranger.tenantId, stranger.propertyId, inv.id],
        ['statement', stranger.tenantId, stranger.propertyId, exportId],
        ['invoice_posted', stranger.tenantId, owner.propertyId, inv.id],
        ['invoice_posted', owner.tenantId, stranger.propertyId, inv.id],
        ['statement', owner.tenantId, stranger.propertyId, exportId],
      ] as const;
      const eventIds = jobs.map(() => ids.next());
      for (const [i, [kind, tenantId, propertyId, subjectId]] of jobs.entries())
        await q.queue.add(
          kind,
          { kind, tenantId, propertyId, subjectId, eventId: eventIds[i]! },
          { jobId: eventIds[i]! },
        );
      const isMine = (j: { id?: string }) => eventIds.includes(String(j.id));
      await until(
        'all jobs done',
        async () => (await q.queue.getJobs(['completed', 'failed'])).filter(isMine).length === jobs.length,
      );
      await sleep(1500);
      const done = (await q.queue.getJobs(['completed', 'failed'])).filter(isMine);
      expect(done.map((j) => [j.finishedOn ? 'done' : 'open', j.attemptsMade])).toEqual(jobs.map(() => ['done', 1]));
      expect(done.every((j) => j.failedReason === undefined || j.failedReason === '')).toBe(true);
      expect(h.calls.processor).toBe(jobs.length);
      expect(h.calls.invoiceRenders + h.calls.statementRenders).toBe(0);
      expect(await pdfKey(inv.id)).toBeNull();
      const exp = await db.superPool.query(`SELECT state, pdf_key FROM receivables.statement_export WHERE id = $1`, [
        exportId,
      ]);
      expect(exp.rows).toEqual([{ state: 'requested', pdf_key: null }]);
      expect(h.logs).toHaveLength(jobs.length);
      for (const l of h.logs) expect(l).toMatchObject({ outcome: 'not_found' });
      const text = JSON.stringify([h.logs, h.alerts, consoleSpy.map((s) => s.mock.calls)]);
      expect(text).not.toMatch(PII_RE);
      expect(text).not.toContain(inv.number);
    } finally {
      consoleSpy.forEach((s) => s.mockRestore());
      await q.stop();
    }
  });

  it('BIL-07 / BIL-13: a job naming a document that does not exist ends as not_found on the first attempt, with ids and the outcome in the log', async () => {
    const t = await newTenant(db);
    const h = harness(t);
    const q = start(h.processor, h.sink);
    try {
      const kinds = ['invoice_posted', 'invoice_cancelled', 'statement'] as const;
      for (const kind of kinds) {
        const eventId = ids.next();
        await q.queue.add(
          kind,
          { kind, tenantId: t.tenantId, propertyId: t.propertyId, subjectId: ids.next(), eventId },
          { jobId: eventId },
        );
      }
      await until(
        'three jobs done',
        async () => (await q.queue.getJobs(['completed'])).filter((j) => j.data.tenantId === t.tenantId).length === 3,
      );
      await sleep(1200);
      expect(h.calls.processor).toBe(3);
      expect(h.logs.map((l) => l.outcome)).toEqual(['not_found', 'not_found', 'not_found']);
      for (const l of h.logs)
        expect(Object.keys(l).sort()).toEqual(
          expect.arrayContaining(['eventId', 'kind', 'msg', 'outcome', 'propertyId', 'tenantId']),
        );
      expect(JSON.stringify(h.logs)).not.toMatch(PII_RE);
    } finally {
      await q.stop();
    }
  });

  it('BIL-07 / ADR-0006: a malformed payload is not a transient failure: it must not be retried in a loop, and no personal data reaches log, alert or dead letter', async () => {
    const t = await newTenant(db);
    const h = harness(t);
    const q = start(h.processor, h.sink);
    try {
      const bad = [
        {
          kind: 'invoice_posted',
          tenantId: 'not-a-uuid',
          propertyId: t.propertyId,
          subjectId: ids.next(),
          eventId: ids.next(),
        },
        {
          kind: 'unknown_kind',
          tenantId: t.tenantId,
          propertyId: t.propertyId,
          subjectId: ids.next(),
          eventId: ids.next(),
        },
        {
          kind: 'invoice_posted',
          tenantId: t.tenantId,
          propertyId: t.propertyId,
          subjectId: ids.next(),
          eventId: ids.next(),
          memberName: PII.member,
        },
        null,
        'a string',
      ];
      const jobIds: string[] = [];
      for (const [i, data] of bad.entries()) {
        const jobId = ids.next();
        jobIds.push(jobId);
        await q.queue.add(`bad-${i}`, data, { jobId });
      }
      // Default options of the render queue: 5 attempts, exponential backoff from 1 s. A loop shows as more than one call per job.
      await sleep(3800);
      expect(h.calls.processor, 'each malformed job is attempted once, not retried').toBe(bad.length);
      expect(h.calls.invoiceRenders + h.calls.statementRenders).toBe(0);
      const text = JSON.stringify([h.logs, h.alerts, await Promise.all(jobIds.map(deadLetters))]);
      expect(text).not.toContain(PII.member);
    } finally {
      await q.stop();
    }
  });
});

describe('BIL-07 / CLAUDE.md section 10 probe 3b: a rejected payload and personal data', () => {
  it('BIL-07 / CLAUDE.md 10: a rejected job whose payload carries a stray personal field leaves no personal data in the log, the alert or the dead letter', async () => {
    const t = await newTenant(db);
    const h = harness(t);
    const q = start(h.processor, h.sink, { ...renderJobOptions(), attempts: 1 });
    const jobId = ids.next();
    try {
      await q.queue.add(
        'invoice_posted',
        {
          kind: 'invoice_posted',
          tenantId: t.tenantId,
          propertyId: t.propertyId,
          subjectId: ids.next(),
          eventId: jobId,
          memberName: PII.member,
        },
        { jobId },
      );
      await until('dead letter', async () => (await deadLetters(jobId)).length === 1, 20_000);
      const text = JSON.stringify([h.logs, h.alerts, await deadLetters(jobId)]);
      expect(text).not.toContain(PII.member);
    } finally {
      await q.stop();
    }
  });
});

describe('BIL-07 / BR-COM-04 / NFR-13 probe 5: retry exhaustion', () => {
  it('BR-COM-04: a render that fails every attempt is attempted its budget, dead-lettered once and alerted once, then re-adding the same job id does nothing', async () => {
    const t = await newTenant(db);
    const inv = await postInvoiceOn(db, t);
    const h = harness(t, true);
    const q = start(h.processor, h.sink, {
      ...renderJobOptions(),
      attempts: 3,
      backoff: { type: 'fixed', delay: 100 },
    });
    const eventId = ids.next();
    try {
      const data = {
        kind: 'invoice_posted',
        tenantId: t.tenantId,
        propertyId: t.propertyId,
        subjectId: inv.id,
        eventId,
      } as const;
      await q.queue.add('invoice_posted', data, { jobId: eventId });
      await until('dead letter', async () => (await deadLetters(eventId)).length === 1, 30_000);
      await sleep(1500);
      expect(h.calls.invoiceRenders).toBe(3);
      const letters = await deadLetters(eventId);
      expect(letters).toHaveLength(1);
      expect(letters[0]!.attempts).toBe(3);
      expect(letters[0]!.payload).toEqual(data);
      expect(letters[0]!.error).toContain('renderer crashed');
      expect(h.alerts.filter((a) => a.name === 'job_dead_lettered' && a.context.jobId === eventId)).toHaveLength(1);
      expect(h.alerts.filter((a) => a.name === 'dead_letter_write_failed')).toHaveLength(0);
      expect(await pdfKey(inv.id)).toBeNull();
      // The same event relayed again must not revive or double-alert the exhausted job.
      await q.queue.add('invoice_posted', data, { jobId: eventId });
      await sleep(1500);
      expect(h.calls.invoiceRenders).toBe(3);
      expect(await deadLetters(eventId)).toHaveLength(1);
      expect(h.alerts.filter((a) => a.name === 'job_dead_lettered' && a.context.jobId === eventId)).toHaveLength(1);
      expect(JSON.stringify([h.logs, h.alerts])).not.toMatch(PII_RE);
    } finally {
      await q.stop();
    }
  });
});
