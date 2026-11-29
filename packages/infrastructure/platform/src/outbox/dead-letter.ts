import type { IdGenerator } from '@propsquare/shared-kernel';
import type { Pool } from '../db/pool';
import { bigintReplacer } from './outbox';

/** Port: raise an operational alert (H-3). Production: structured log with `alert: true` + Sentry message. */
export interface AlertSink {
  alert(name: string, context: Readonly<Record<string, unknown>>): void;
}

/**
 * I5 slice 0 fix F3: BullMQ emits 'failed' for a job it will retry as well as for one that has ended failed. The job's state
 * decides: only a job in the failed set has no attempt left (a retry is pending in wait, delayed or active).
 */
export async function hasEndedFailed(job: { getState(): Promise<string> }): Promise<boolean> {
  return (await job.getState()) === 'failed';
}

export interface DeadLetter {
  readonly queue: string;
  readonly jobId: string;
  readonly jobName: string;
  readonly tenantId: string | null;
  readonly payload: unknown;
  readonly error: string;
  readonly attempts: number;
}

/**
 * Record a job that exhausted its retries into `platform.dead_letter` (ps_system pool) and alert.
 * Idempotent per (queue, job id): a second report for the same job updates the error, never duplicates.
 * Never throws — losing the dead-letter write must not crash the worker; the alert still fires.
 */
export async function recordDeadLetter(
  systemPool: Pool,
  letter: DeadLetter,
  deps: { ids: IdGenerator; alerts: AlertSink },
): Promise<void> {
  try {
    await systemPool.query(
      `INSERT INTO platform.dead_letter (id, queue, job_id, job_name, tenant_id, payload, error, attempts)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
       ON CONFLICT (queue, job_id) DO UPDATE SET error = EXCLUDED.error, attempts = EXCLUDED.attempts, failed_at = now()`,
      [
        deps.ids.next(),
        letter.queue,
        letter.jobId,
        letter.jobName,
        letter.tenantId,
        JSON.stringify(letter.payload ?? null, bigintReplacer),
        letter.error.slice(0, 2000),
        letter.attempts,
      ],
    );
  } catch (error) {
    deps.alerts.alert('dead_letter_write_failed', {
      queue: letter.queue,
      jobId: letter.jobId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  deps.alerts.alert('job_dead_lettered', {
    queue: letter.queue,
    jobId: letter.jobId,
    jobName: letter.jobName,
    tenantId: letter.tenantId,
    attempts: letter.attempts,
  });
}
