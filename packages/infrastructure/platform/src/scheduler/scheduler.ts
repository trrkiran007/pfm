import type { Clock } from '@propsquare/shared-kernel';
import type { Tx } from '../db/tenant-context';

/**
 * Scheduled jobs (ADR-0006: scheduled reminders, hold-expiry sweep, reconciliation). The clock is injected, so a
 * simulated clock triggers ticks deterministically in tests (CLAUDE.md section 13).
 *
 * Mechanism: a ticker runs on every replica and enqueues the current slot of every definition. The job id is
 * `name@slot` (and `#tenantId` for tenant children), so a slot runs once even when several ticks or replicas enqueue
 * it. Retries and dead letters are those of the queue (ADR-0006: 5 attempts, exponential backoff, dead letter).
 */

export interface ScheduleContext {
  readonly now: Date;
  /** Start of the interval the job belongs to. Repeat runs of one slot share it. */
  readonly slot: Date;
}

export interface SystemJobDefinition {
  readonly kind: 'system';
  readonly name: string;
  readonly everyMs: number;
  /** Retries before dead-lettering. Default 5 (ADR-0006). */
  readonly attempts?: number;
  /** Runs once per slot. Cross-tenant work is only allowed here when it enumerates and fans out (CLAUDE.md section 5). */
  readonly run: (ctx: ScheduleContext) => Promise<void>;
}

/** Safety cap on transactions of one tenant job in one slot (m17). The rest of a backlog waits for the next slot. */
export const DEFAULT_MAX_BATCHES = 20;

export interface TenantJobDefinition {
  readonly kind: 'tenant';
  /** The default: each batch runs inside the tenant's transaction (see TenantIdJobDefinition for the other). */
  readonly transaction?: 'tenant';
  readonly name: string;
  readonly everyMs: number;
  readonly attempts?: number;
  /**
   * Runs one batch inside that tenant's RLS transaction. Returning `true` means more due work may remain: the processor
   * then runs the next batch in a new transaction (m17), up to `maxBatches` transactions per slot.
   */
  readonly run: (ctx: ScheduleContext & { readonly tenantId: string; readonly tx: Tx }) => Promise<boolean | void>;
  readonly maxBatches?: number;
}

/**
 * I4 slice 6 (M4, CLAUDE.md section 9): a tenant job with `transaction: 'none'` opens no transaction of its own. It is handed
 * the tenant id and its use cases open their own transactions with that tenant's RLS context, so it never holds a connection
 * while it waits for another one (a `tenant` job holds its tenant transaction for the whole batch, which starves a pool
 * smaller than the jobs running at once). Its parent fans out exactly as for a `tenant` job.
 */
export interface TenantIdJobDefinition {
  readonly kind: 'tenant';
  readonly transaction: 'none';
  readonly name: string;
  readonly everyMs: number;
  readonly attempts?: number;
  readonly run: (ctx: ScheduleContext & { readonly tenantId: string }) => Promise<void>;
}

export type ScheduledJobDefinition = SystemJobDefinition | TenantJobDefinition | TenantIdJobDefinition;

/** Queue payload. The job name is the definition name. `tenantId` is set only on tenant children. */
export interface ScheduledJobPayload {
  readonly slot: string;
  readonly tenantId?: string;
}

/** A job as the processor sees it: name, slot and (for children) tenant. */
export interface ScheduledJobRef {
  readonly name: string;
  readonly slot: string;
  readonly tenantId?: string;
}

/** Port: enqueue one job. `jobId` makes the enqueue idempotent while the job is retained. */
export interface ScheduleQueue {
  add(name: string, payload: ScheduledJobPayload, jobId: string, opts?: { readonly attempts?: number }): Promise<void>;
  /**
   * I7 slice 4 (R26 / OQ-371): as add, but a failed job holding the id (kept for the dead letter) is removed first, so the job runs
   * again. Required of every queue (R29 m4): no silent fallback to add.
   */
  addReplacingFailed(
    name: string,
    payload: ScheduledJobPayload,
    jobId: string,
    opts?: { readonly attempts?: number },
  ): Promise<void>;
}

/** Port: the active tenants (the only cross-tenant read a scheduler performs, read-only). */
export interface TenantDirectory {
  activeTenantIds(): Promise<readonly string[]>;
}

export const SCHEDULED_JOBS_QUEUE = 'propsquare.scheduled-jobs';

/** Start of the interval containing `now`, measured from the epoch. */
export function slotStartOf(now: Date, everyMs: number): Date {
  if (!Number.isInteger(everyMs) || everyMs <= 0) throw new Error('everyMs must be a positive integer');
  return new Date(Math.floor(now.getTime() / everyMs) * everyMs);
}

/**
 * BullMQ accepts a custom job id with at most two colons (the ISO slot has two), so a tenant child uses `#` before the
 * tenant id. A `:` there made the parent's fan-out fail with "Custom Id cannot contain :" (ADR-0006).
 */
export function jobIdOf(name: string, slot: Date, tenantId?: string): string {
  const base = `${name}@${slot.toISOString()}`;
  return tenantId ? `${base}#${tenantId}` : base;
}

export interface TickerDeps {
  readonly clock: Clock;
  readonly queue: ScheduleQueue;
  readonly definitions: readonly ScheduledJobDefinition[];
}

export function assertUniqueNames(definitions: readonly ScheduledJobDefinition[]): void {
  const seen = new Set<string>();
  for (const d of definitions) {
    if (seen.has(d.name)) throw new Error(`duplicate scheduled job name: ${d.name}`);
    seen.add(d.name);
  }
}

/** Enqueues the current slot of every definition. Calling it again in the same slot adds nothing new. */
export class SchedulerTicker {
  constructor(private readonly deps: TickerDeps) {
    assertUniqueNames(deps.definitions);
  }

  async tick(now: Date = this.deps.clock.now()): Promise<string[]> {
    const ids: string[] = [];
    for (const def of this.deps.definitions) {
      const slot = slotStartOf(now, def.everyMs);
      const jobId = jobIdOf(def.name, slot);
      await this.deps.queue.add(def.name, { slot: slot.toISOString() }, jobId, { attempts: def.attempts ?? 5 });
      ids.push(jobId);
    }
    return ids;
  }
}

/** Fan-out of one tenant job: enumerate active tenants, enqueue one child per tenant with its own job id. */
export async function fanOutToTenants(
  def: { readonly name: string; readonly attempts?: number },
  input: { readonly slot: Date },
  deps: { readonly directory: TenantDirectory; readonly queue: ScheduleQueue },
): Promise<string[]> {
  const tenants = await deps.directory.activeTenantIds();
  const ids: string[] = [];
  for (const tenantId of tenants) {
    const jobId = jobIdOf(def.name, input.slot, tenantId);
    await deps.queue.add(def.name, { slot: input.slot.toISOString(), tenantId }, jobId, {
      attempts: def.attempts ?? 5,
    });
    ids.push(jobId);
  }
  return ids;
}

export interface ProcessorDeps {
  readonly definitions: readonly ScheduledJobDefinition[];
  readonly clock: Clock;
  readonly queue: ScheduleQueue;
  readonly directory: TenantDirectory;
  /** Opens the RLS transaction of one tenant (production: withTenantTransaction on the ps_app pool). */
  readonly withTenant: <T>(tenantId: string, fn: (tx: Tx) => Promise<T>) => Promise<T>;
}

/**
 * Processes one scheduled job. A tenant job without a tenant is the parent: it only enumerates and fans out.
 * A tenant job with a tenant is a child: it runs inside that tenant's transaction and nowhere else.
 */
export async function processScheduledJob(job: ScheduledJobRef, deps: ProcessorDeps): Promise<void> {
  const def = deps.definitions.find((d) => d.name === job.name);
  if (!def) throw new Error(`unknown scheduled job: ${job.name}`);
  const ctx = { now: deps.clock.now(), slot: new Date(job.slot) };

  if (def.kind === 'system') {
    await def.run(ctx);
    return;
  }
  if (job.tenantId === undefined) {
    await fanOutToTenants(def, { slot: ctx.slot }, { directory: deps.directory, queue: deps.queue });
    return;
  }
  const tenantId = job.tenantId;
  // M4: a job with no transaction is handed the tenant id; its use cases open their own (one connection at a time).
  if (def.transaction === 'none') {
    await def.run({ ...ctx, tenantId });
    return;
  }
  const cap = def.maxBatches ?? DEFAULT_MAX_BATCHES;
  // m17: one transaction per batch, so a long backlog never holds one transaction open for the whole slot.
  for (let batches = 1; ; batches++) {
    const more = await deps.withTenant(tenantId, (tx) => def.run({ ...ctx, tenantId, tx }));
    if (more !== true || batches >= cap) return;
  }
}

export interface SchedulerRuntime {
  readonly ticker: SchedulerTicker;
  /** Stops the periodic ticks. Jobs already enqueued still run. */
  stop(): Promise<void>;
}

/** Ticks every `tickMs` on the real or injected clock. `tickMs` must be no larger than the smallest interval. */
export function startScheduler(
  deps: TickerDeps & { readonly tickMs: number; readonly onError?: (error: unknown) => void },
): SchedulerRuntime {
  const ticker = new SchedulerTicker(deps);
  let running: Promise<unknown> = Promise.resolve();
  const timer = setInterval(() => {
    // A failed tick (queue unavailable) is reported, never swallowed: the next tick retries the same slot.
    running = running.then(() => ticker.tick()).catch((error: unknown) => deps.onError?.(error));
  }, deps.tickMs);
  return {
    ticker,
    async stop() {
      clearInterval(timer);
      await running;
    },
  };
}
