import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import { Queue } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EventEnvelope } from '@propsquare/contracts';
import { DOMAIN_EVENTS_QUEUE } from '@propsquare/contracts';
import { BullMqEventPublisher, createRedis, pingRedis, redisConnectionFromUrl } from '../src';
import { PROPERTY_A1, TENANT_A, uuidN } from './support/postgres';

let container: StartedRedisContainer;
let url: string;
let publisher: BullMqEventPublisher;

const envelope = (n: number): EventEnvelope => ({
  id: uuidN(n),
  type: 'fixture.widget.created.v1',
  occurredAt: '2026-04-01T10:00:00.000Z',
  tenantId: TENANT_A,
  propertyId: PROPERTY_A1,
  aggregateId: uuidN(1000 + n),
  payload: { n },
  traceparent: null,
});

beforeAll(async () => {
  container = await new RedisContainer('redis:7-alpine').start();
  url = container.getConnectionUrl();
  publisher = new BullMqEventPublisher(redisConnectionFromUrl(url));
});
afterAll(async () => {
  await publisher?.close();
  await container?.stop();
});

describe('ADR-0006 BullMQ publisher (jobId = event id)', () => {
  it('ADR-0006: publishing the same envelope twice yields one job with jobId = event id', async () => {
    const e = envelope(1);
    await publisher.publish([e]);
    await publisher.publish([e]);
    const counts = await publisher.queue.getJobCounts('waiting', 'delayed', 'active', 'completed', 'failed');
    expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBe(1);
    const job = await publisher.queue.getJob(e.id);
    expect(job?.id).toBe(e.id);
    expect(job?.name).toBe('fixture.widget.created.v1');
    expect(job?.data).toEqual(e);
    expect(job?.opts.attempts).toBe(5);
    expect(job?.opts.backoff).toEqual({ type: 'exponential', delay: 1000 });
  });

  it('ADR-0006: a mixed batch containing a duplicate adds only the new ids', async () => {
    await publisher.publish([envelope(1), envelope(2), envelope(3)]);
    const jobs = await publisher.queue.getJobs(['waiting']);
    expect(jobs.map((j) => j.id).sort()).toEqual([uuidN(1), uuidN(2), uuidN(3)]);
  });

  it('ADR-0006: an empty batch is a no-op', async () => {
    const before = await publisher.queue.getJobCounts('waiting');
    await publisher.publish([]);
    expect(await publisher.queue.getJobCounts('waiting')).toEqual(before);
  });

  it('ADR-0006: jobs land on the domain-events queue', async () => {
    expect(publisher.queue.name).toBe(DOMAIN_EVENTS_QUEUE);
    const q = new Queue(DOMAIN_EVENTS_QUEUE, { connection: redisConnectionFromUrl(url) });
    try {
      expect(await q.getJobCounts('waiting')).toMatchObject({ waiting: 3 });
    } finally {
      await q.close();
    }
  });
});

describe('R54 (I7 slice 8 fix pass) the publisher delays the jobs a timed-job rule names', () => {
  it('R54: a timed job gets its own id and delay; two events naming one job id make one job; other events keep jobId = event id', async () => {
    const timedJobOf = (e: EventEnvelope) =>
      (e.payload as { n: number }).n >= 100
        ? { jobId: `held-${String(e.aggregateId)}@1800000000000`, delayMs: 60_000 }
        : null;
    const timed = new BullMqEventPublisher(redisConnectionFromUrl(url), 'fixture-timed', { timedJobOf });
    try {
      const a = { ...envelope(101), aggregateId: uuidN(7) };
      const b = { ...envelope(102), aggregateId: uuidN(7) };
      await timed.publish([a, b, envelope(5)]);
      const jobId = `held-${uuidN(7)}@1800000000000`;
      const job = await timed.queue.getJob(jobId);
      expect([job?.id, await job?.getState(), job?.opts.delay, job?.data]).toEqual([jobId, 'delayed', 60_000, a]);
      expect((await timed.queue.getJobs(['delayed'])).map((j) => j.id)).toEqual([jobId]);
      expect((await timed.queue.getJobs(['waiting'])).map((j) => j.id)).toEqual([uuidN(5)]);
      await timed.publish([a]);
      expect(await timed.queue.getJobCounts('delayed')).toMatchObject({ delayed: 1 });
    } finally {
      await timed.close();
    }
  });
});

describe('ADR-0006 redis connection helpers', () => {
  it('ADR-0006: redisConnectionFromUrl parses host, port, auth, db and tls', () => {
    expect(redisConnectionFromUrl('redis://:p%40ss@cache.local:6380/2')).toMatchObject({
      host: 'cache.local',
      port: 6380,
      password: 'p@ss',
      db: 2,
      tls: undefined,
      maxRetriesPerRequest: null,
    });
    expect(redisConnectionFromUrl('rediss://u:pw@h')).toMatchObject({ host: 'h', port: 6379, username: 'u', tls: {} });
    expect(redisConnectionFromUrl('redis://h:6379')).toMatchObject({ db: undefined, password: undefined });
  });

  it('ADR-0006: pingRedis reports true when up and false when down', async () => {
    const r = createRedis(url);
    try {
      await new Promise<void>((resolve) => (r.status === 'ready' ? resolve() : r.once('ready', () => resolve())));
      expect(await pingRedis(r)).toBe(true);
    } finally {
      r.disconnect();
    }
    const dead = createRedis('redis://127.0.0.1:1');
    dead.on('error', () => undefined);
    try {
      expect(await pingRedis(dead)).toBe(false);
    } finally {
      dead.disconnect();
    }
  });
});

describe('BR-COM-04 retry policy per event type (m4)', () => {
  it('BR-COM-04: Given a policy that gives one event type 4 attempts, When published, Then that job has 4 attempts and the others keep 5', async () => {
    const policed = new BullMqEventPublisher(redisConnectionFromUrl(url), DOMAIN_EVENTS_QUEUE, {
      attemptsFor: (type) => (type === 'fixture.notify.sent.v1' ? 4 : 5),
    });
    try {
      const notify = { ...envelope(40), type: 'fixture.notify.sent.v1' };
      const other = envelope(41);
      await policed.publish([notify, other]);
      expect((await policed.queue.getJob(notify.id))?.opts.attempts).toBe(4);
      expect((await policed.queue.getJob(other.id))?.opts.attempts).toBe(5);
    } finally {
      await policed.close();
    }
  });
});
