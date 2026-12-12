import type { IdGenerator } from '@propsquare/shared-kernel';
import { Queue, Worker, type ConnectionOptions, type Job } from 'bullmq';
import type { Pool } from '../db/pool';
import { recordDeadLetter, type AlertSink } from '../outbox/dead-letter';
import {
  processScheduledJob,
  SCHEDULED_JOBS_QUEUE,
  type ProcessorDeps,
  type ScheduledJobPayload,
  type ScheduleQueue,
} from './scheduler';

/**
 * BullMQ adapter of the schedule queue (ADR-0006). Retention keeps a slot's job id for a day so a late tick of the same
 * slot is deduplicated; the default retry policy is 5 attempts with exponential backoff.
 */
export class BullMqScheduleQueue implements ScheduleQueue {
  readonly queue: Queue<ScheduledJobPayload>;

  constructor(connection: ConnectionOptions, queueName: string = SCHEDULED_JOBS_QUEUE) {
    this.queue = new Queue<ScheduledJobPayload>(queueName, {
      connection,
      defaultJobOptions: {
        attempts: 5,
        backoff: { type: 'exponential', delay: 1_000 },
        removeOnComplete: { age: 24 * 3600, count: 10_000 },
        removeOnFail: false,
      },
    });
  }

  async add(
    name: string,
    payload: ScheduledJobPayload,
    jobId: string,
    opts?: { readonly attempts?: number },
  ): Promise<void> {
    await this.queue.add(name, payload, { jobId, ...(opts?.attempts ? { attempts: opts.attempts } : {}) });
  }

  /** R26 (OQ-371): a failed job of the id is removed (a racing removal is tolerated), then the job is added as by add. */
  async addReplacingFailed(
    name: string,
    payload: ScheduledJobPayload,
    jobId: string,
    opts?: { readonly attempts?: number },
  ): Promise<void> {
    const existing = await this.queue.getJob(jobId);
    if (existing && (await existing.isFailed())) await existing.remove().catch(() => undefined);
    await this.add(name, payload, jobId, opts);
  }

  close(): Promise<void> {
    return this.queue.close();
  }
}

/** ADR-0006: a failed job is dead-lettered once its retries are exhausted, never dropped silently. */
export function isExhausted(attemptsMade: number, attempts: number | undefined): boolean {
  return attemptsMade >= (attempts ?? 1);
}

export interface ScheduledWorkerDeps {
  readonly connection: ConnectionOptions;
  readonly processor: Omit<ProcessorDeps, 'queue'> & { readonly queue: ScheduleQueue };
  /** ps_system pool: the dead-letter write needs no tenant context (platform.dead_letter). */
  readonly systemPool: Pool;
  readonly ids: IdGenerator;
  readonly alerts: AlertSink;
  readonly queueName?: string;
  readonly concurrency?: number;
}

/** Starts the worker that runs scheduled jobs. Tenant children run in their own RLS transaction (processor). */
export function startScheduledJobWorker(deps: ScheduledWorkerDeps): Worker<ScheduledJobPayload> {
  const queueName = deps.queueName ?? SCHEDULED_JOBS_QUEUE;
  const worker = new Worker<ScheduledJobPayload>(
    queueName,
    async (job: Job<ScheduledJobPayload>) => {
      await processScheduledJob(
        {
          name: job.name,
          slot: job.data.slot,
          ...(job.data.tenantId === undefined ? {} : { tenantId: job.data.tenantId }),
        },
        deps.processor,
      );
    },
    { connection: deps.connection, concurrency: deps.concurrency ?? 4 },
  );
  worker.on('failed', (job, error) => {
    if (!job || !isExhausted(job.attemptsMade, job.opts.attempts)) return;
    void recordDeadLetter(
      deps.systemPool,
      {
        queue: queueName,
        jobId: String(job.id),
        jobName: job.name,
        tenantId: job.data?.tenantId ?? null,
        payload: job.data,
        error: error.message,
        attempts: job.attemptsMade,
      },
      { ids: deps.ids, alerts: deps.alerts },
    );
  });
  return worker;
}
