import { FixedClock } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import type { Tx } from '../db/tenant-context';
import {
  fanOutToTenants,
  jobIdOf,
  processScheduledJob,
  SchedulerTicker,
  slotStartOf,
  type ScheduledJobDefinition,
  type TenantJobDefinition,
  type ScheduleQueue,
  type ScheduledJobPayload,
  type TenantDirectory,
} from './scheduler';

const T0 = new Date('2026-11-22T10:00:00.000Z');

/** Queue fake that keeps the first job per job id, like BullMQ does while a job is retained. */
function memoryQueue() {
  const jobs = new Map<string, { name: string; payload: ScheduledJobPayload; attempts?: number }>();
  const add: ScheduleQueue['add'] = async (name, payload, jobId, opts) => {
    if (!jobs.has(jobId)) jobs.set(jobId, { name, payload, ...(opts?.attempts ? { attempts: opts.attempts } : {}) });
  };
  // This fake holds no failed job, so replacing a failed one is adding.
  const queue: ScheduleQueue = { add, addReplacingFailed: add };
  return { queue, jobs };
}

/** R29 m4: every schedule queue can replace a failed job of an id (no silent fallback to add). Checked by tsc. */
// @ts-expect-error R29 m4: a queue without addReplacingFailed is not a ScheduleQueue.
export const queueWithoutReplace: ScheduleQueue = { add: async () => undefined };

const sweep: ScheduledJobDefinition = {
  kind: 'system',
  name: 'bookings.stale-hold-sweep',
  everyMs: 60_000,
  run: async () => undefined,
};

describe('ADR-0006 scheduler: slots and ticks on an injected clock', () => {
  it('ADR-0006: Given an instant, When the slot is computed, Then it is the start of the interval containing it', () => {
    expect(slotStartOf(new Date('2026-11-22T10:01:30.500Z'), 60_000).toISOString()).toBe('2026-11-22T10:01:00.000Z');
    expect(slotStartOf(new Date('2026-11-22T10:01:00.000Z'), 60_000).toISOString()).toBe('2026-11-22T10:01:00.000Z');
  });

  it('ADR-0006: Given a simulated clock, When ticks run inside one slot, Then the job is enqueued once (jobId = name at slot)', async () => {
    const clock = new FixedClock(T0);
    const { queue, jobs } = memoryQueue();
    const ticker = new SchedulerTicker({ clock, queue, definitions: [sweep] });
    await ticker.tick();
    clock.advanceMs(30_000);
    await ticker.tick();
    expect(jobs.size).toBe(1);
    expect([...jobs.keys()]).toEqual([jobIdOf(sweep.name, T0)]);
  });

  it('ADR-0006: Given the clock moves into the next slot, When ticked, Then a new job is enqueued for that slot only', async () => {
    const clock = new FixedClock(T0);
    const { queue, jobs } = memoryQueue();
    const ticker = new SchedulerTicker({ clock, queue, definitions: [sweep] });
    await ticker.tick();
    clock.advanceMs(60_000);
    await ticker.tick();
    expect(jobs.size).toBe(2);
    expect(jobs.get(jobIdOf(sweep.name, new Date(T0.getTime() + 60_000)))?.payload.slot).toBe(
      '2026-11-22T10:01:00.000Z',
    );
  });

  it('ADR-0006: Given two definitions with one name, Then the scheduler refuses to start', () => {
    const { queue } = memoryQueue();
    expect(() => new SchedulerTicker({ clock: new FixedClock(T0), queue, definitions: [sweep, { ...sweep }] })).toThrow(
      /duplicate scheduled job/,
    );
  });
});

describe('ADR-0006 cross-tenant scheduler jobs only enumerate and fan out', () => {
  const directory: TenantDirectory = { activeTenantIds: async () => ['t-a', 't-b'] };
  const reminders: TenantJobDefinition = {
    kind: 'tenant',
    name: 'communications.reminder-dispatch',
    everyMs: 900_000,
    run: async () => undefined,
  };

  it('ADR-0006: Given active tenants, When the parent job fans out, Then one child per tenant carries only the tenant id and slot', async () => {
    const { queue, jobs } = memoryQueue();
    const ids = await fanOutToTenants(reminders, { slot: T0 }, { directory, queue });
    expect(ids).toHaveLength(2);
    const children = [...jobs.values()];
    expect(children.map((j) => j.payload.tenantId)).toEqual(['t-a', 't-b']);
    expect(children.every((j) => j.name === reminders.name)).toBe(true);
    expect(children[0]?.payload.slot).toBe(T0.toISOString());
  });

  it('ADR-0006: Given the same slot fanned out twice, Then children are not duplicated', async () => {
    const { queue, jobs } = memoryQueue();
    await fanOutToTenants(reminders, { slot: T0 }, { directory, queue });
    await fanOutToTenants(reminders, { slot: T0 }, { directory, queue });
    expect(jobs.size).toBe(2);
  });

  it('ADR-0006: Given a tenant job payload with a tenant id, When processed, Then the child runs in that tenant context only', async () => {
    const seen: string[] = [];
    const def: TenantJobDefinition = {
      kind: 'tenant',
      name: reminders.name,
      everyMs: 900_000,
      run: async (ctx) => {
        seen.push(ctx.tenantId);
      },
    };
    const deps = {
      definitions: [def],
      clock: new FixedClock(T0),
      queue: memoryQueue().queue,
      directory,
      withTenant: <T>(tenantId: string, fn: (tx: Tx) => Promise<T>) => fn({ tenantId } as unknown as Tx),
    };
    await processScheduledJob({ name: def.name, slot: T0.toISOString(), tenantId: 't-b' }, deps);
    expect(seen).toEqual(['t-b']);
  });

  it('ADR-0006: Given a parent payload without a tenant, When processed, Then it only fans out and runs no tenant work', async () => {
    let ran = false;
    const def: TenantJobDefinition = {
      kind: 'tenant',
      name: reminders.name,
      everyMs: 900_000,
      run: async () => {
        ran = true;
      },
    };
    const { queue, jobs } = memoryQueue();
    await processScheduledJob(
      { name: def.name, slot: T0.toISOString() },
      { definitions: [def], clock: new FixedClock(T0), queue, directory, withTenant: (_id, fn) => fn({} as never) },
    );
    expect(ran).toBe(false);
    expect(jobs.size).toBe(2);
  });
});

describe('m17 a tenant job drains a backlog with one transaction per batch, up to a safety cap', () => {
  const directory: TenantDirectory = { activeTenantIds: async () => [] };
  const slot = T0.toISOString();

  /** Records the tenant of every transaction the processor opens for the job. */
  function transactions() {
    const opened: string[] = [];
    const withTenant = async <T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> => {
      opened.push(tenantId);
      return fn({ tenantId } as unknown as Tx);
    };
    return { opened, withTenant };
  }

  it('m17: Given a backlog of three full batches, When processed, Then the job opens one transaction per batch and stops when a batch is not full', async () => {
    const { queue } = memoryQueue();
    let batch = 0;
    const def: TenantJobDefinition = {
      kind: 'tenant',
      name: 'bookings.backlog-test',
      everyMs: 60_000,
      run: async () => {
        batch += 1;
        return batch < 3;
      },
    };
    const tx = transactions();
    await processScheduledJob(
      { name: def.name, slot, tenantId: 't-b' },
      { definitions: [def], clock: new FixedClock(T0), queue, directory, withTenant: tx.withTenant },
    );
    expect(tx.opened).toEqual(['t-b', 't-b', 't-b']);
  });

  it('m17: Given a backlog that never ends, When processed, Then the safety cap bounds the transactions of one slot', async () => {
    const { queue } = memoryQueue();
    const def: TenantJobDefinition = {
      kind: 'tenant',
      name: 'bookings.capped-test',
      everyMs: 60_000,
      maxBatches: 4,
      run: async () => true,
    };
    const tx = transactions();
    await processScheduledJob(
      { name: def.name, slot, tenantId: 't-b' },
      { definitions: [def], clock: new FixedClock(T0), queue, directory, withTenant: tx.withTenant },
    );
    expect(tx.opened).toHaveLength(4);
  });

  it('m17: Given no more work after the first batch, Then a single transaction runs', async () => {
    const { queue } = memoryQueue();
    const def: TenantJobDefinition = {
      kind: 'tenant',
      name: 'bookings.single-test',
      everyMs: 60_000,
      run: async () => undefined,
    };
    const tx = transactions();
    await processScheduledJob(
      { name: def.name, slot, tenantId: 't-b' },
      { definitions: [def], clock: new FixedClock(T0), queue, directory, withTenant: tx.withTenant },
    );
    expect(tx.opened).toEqual(['t-b']);
  });
});

describe('M4 (CLAUDE.md section 9): a job with no transaction is handed the tenant id and opens none of its own', () => {
  const directory: TenantDirectory = { activeTenantIds: async () => ['t-a', 't-b'] };

  it('M4: Given a job with transaction none and a tenant id, When processed, Then it runs with that tenant and no tenant transaction is opened', async () => {
    const seen: string[] = [];
    let opened = 0;
    const def: ScheduledJobDefinition = {
      kind: 'tenant',
      transaction: 'none',
      name: 'receivables.m4-probe',
      everyMs: 900_000,
      run: async (ctx) => {
        seen.push(ctx.tenantId);
      },
    };
    await processScheduledJob(
      { name: def.name, slot: T0.toISOString(), tenantId: 't-m4' },
      {
        definitions: [def],
        clock: new FixedClock(T0),
        queue: memoryQueue().queue,
        directory,
        withTenant: async (tenantId, fn) => {
          opened += 1;
          return fn({ tenantId } as unknown as Tx);
        },
      },
    );
    expect(seen).toEqual(['t-m4']);
    expect(opened).toBe(0);
  });

  it('M4: Given a job with transaction none and a parent payload without a tenant, When processed, Then it fans out per tenant and runs no tenant work', async () => {
    const { queue, jobs } = memoryQueue();
    let ran = 0;
    const def: ScheduledJobDefinition = {
      kind: 'tenant',
      transaction: 'none',
      name: 'receivables.m4-fan',
      everyMs: 900_000,
      run: async () => {
        ran += 1;
      },
    };
    await processScheduledJob(
      { name: def.name, slot: T0.toISOString() },
      {
        definitions: [def],
        clock: new FixedClock(T0),
        queue,
        directory,
        withTenant: async () => {
          throw new Error('no transaction is opened by a tenant-id job');
        },
      },
    );
    expect(ran).toBe(0);
    expect([...jobs.values()].map((j) => j.payload.tenantId)).toEqual(['t-a', 't-b']);
  });
});
