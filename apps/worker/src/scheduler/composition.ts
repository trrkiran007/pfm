// Composition of the worker's scheduler (ADR-0006). Slice 5 adds the reminder dispatcher and the stale-hold sweep to
// WORKER_SCHEDULED_JOBS; until then the scheduler runs with no business jobs, which is a valid, tested state.
import {
  BullMqScheduleQueue,
  startScheduledJobWorker,
  startScheduler,
  SystemTenantDirectory,
  withTenantTransaction,
  type AlertSink,
  type Pool,
  type ScheduledJobDefinition,
  type Tx,
} from '@propsquare/platform';
import type { Clock, IdGenerator } from '@propsquare/shared-kernel';
import type { ConnectionOptions } from 'bullmq';

/** Business scheduled jobs of the worker. Empty in I3 slices 1 to 4 (see the iteration plan, slice 5). */
export const WORKER_SCHEDULED_JOBS: readonly ScheduledJobDefinition[] = [];

export interface WorkerSchedulerDeps {
  readonly connection: ConnectionOptions;
  /** ps_app pool: tenant children open their RLS transaction on it. */
  readonly appPool: Pool;
  /** ps_system pool: tenant enumeration and dead letters only. */
  readonly systemPool: Pool;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly alerts: AlertSink;
  readonly definitions?: readonly ScheduledJobDefinition[];
  /** How often every replica checks for due slots. Must not exceed the smallest interval. */
  readonly tickMs: number;
  readonly onTickError: (error: unknown) => void;
}

export interface WorkerScheduler {
  /** One tick at the clock's current instant (the periodic timer calls the same). Tests drive ticks with it. */
  tick(): Promise<string[]>;
  stop(): Promise<void>;
}

export function startWorkerScheduler(deps: WorkerSchedulerDeps): WorkerScheduler {
  const definitions = deps.definitions ?? WORKER_SCHEDULED_JOBS;
  const queue = new BullMqScheduleQueue(deps.connection);
  const processor = {
    definitions,
    clock: deps.clock,
    queue,
    directory: new SystemTenantDirectory(deps.systemPool),
    withTenant: <T>(tenantId: string, fn: (tx: Tx) => Promise<T>) =>
      withTenantTransaction(deps.appPool, { tenantId }, fn),
  };
  const worker = startScheduledJobWorker({
    connection: deps.connection,
    processor,
    systemPool: deps.systemPool,
    ids: deps.ids,
    alerts: deps.alerts,
  });
  const runtime = startScheduler({
    clock: deps.clock,
    queue,
    definitions,
    tickMs: deps.tickMs,
    onError: deps.onTickError,
  });
  return {
    tick: () => runtime.ticker.tick(),
    async stop() {
      await runtime.stop();
      await worker.close();
      await queue.close();
    },
  };
}
