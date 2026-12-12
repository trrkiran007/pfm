import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import { Worker } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { redisConnectionFromUrl } from '../src';
import { BullMqScheduleQueue } from '../src/scheduler/bullmq-scheduler';

/**
 * I7 slice 4 (R26 / OQ-371, ADR-0006): the schedule queue keeps a failed job (removeOnFail: false), so its id would block a new
 * job of the same id forever. addReplacingFailed removes a failed job of that id and adds the job again; a waiting, delayed or
 * active job of that id is left alone (one job per id, as add).
 */
let redis: StartedRedisContainer;
let connection: ReturnType<typeof redisConnectionFromUrl>;

beforeAll(async () => {
  redis = await new RedisContainer('redis:7-alpine').start();
  connection = redisConnectionFromUrl(redis.getConnectionUrl());
}, 240_000);
afterAll(async () => {
  await redis?.stop();
});

async function until(check: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('R26 / OQ-371 BullMqScheduleQueue.addReplacingFailed', () => {
  it('R26: a failed job holding the id is removed and the job is enqueued again', async () => {
    const queueName = `r26-replace-${Date.now()}`;
    const q = new BullMqScheduleQueue(connection, queueName);
    const jobId = 'communications.preferences-backfill#0193a1c2-7b4e-7c1d-9f00-00000000000a';
    let fail = true;
    const runs: string[] = [];
    const worker = new Worker(
      queueName,
      async (job) => {
        runs.push(job.data.slot as string);
        if (fail) throw new Error('backfill failed');
      },
      { connection },
    );
    try {
      await q.add('communications.preferences-backfill', { slot: 'first' }, jobId, { attempts: 1 });
      await until(async () => (await q.queue.getJob(jobId))?.failedReason !== undefined);
      // The plain add is blocked by the failed job: nothing runs again.
      await q.add('communications.preferences-backfill', { slot: 'blocked' }, jobId, { attempts: 1 });
      await new Promise((r) => setTimeout(r, 300));
      expect(runs).toEqual(['first']);
      fail = false;
      await q.addReplacingFailed('communications.preferences-backfill', { slot: 'again' }, jobId, { attempts: 1 });
      await until(async () => (await q.queue.getJob(jobId))?.finishedOn !== undefined && runs.length === 2);
      expect(runs).toEqual(['first', 'again']);
      expect(await (await q.queue.getJob(jobId))?.isCompleted()).toBe(true);
    } finally {
      await worker.close();
      await q.close();
    }
  });

  it('R26: a job of that id still waiting is kept (one job per id)', async () => {
    const queueName = `r26-keep-${Date.now()}`;
    const q = new BullMqScheduleQueue(connection, queueName);
    try {
      await q.add('x', { slot: 'one' }, 'same-id');
      await q.addReplacingFailed('x', { slot: 'two' }, 'same-id');
      expect(await q.queue.getJobCounts('waiting')).toEqual({ waiting: 1 });
      expect((await q.queue.getJob('same-id'))?.data.slot).toBe('one');
    } finally {
      await q.close();
    }
  });
});
