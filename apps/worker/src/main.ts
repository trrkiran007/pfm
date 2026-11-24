// Composition root for the worker process: outbox relay + domain-event consumers (ADR-0006).
import { DOMAIN_EVENTS_QUEUE, EventEnvelopeSchema, type EventEnvelope } from '@propsquare/contracts';
import {
  BullMqEventPublisher,
  createLogger,
  createPool,
  FakeNotificationPort,
  initTelemetry,
  loadEnv,
  LoggingAlertSink,
  recordDeadLetter,
  redisConnectionFromUrl,
  startOutboxRelay,
  SystemClock,
  UuidV7Generator,
} from '@propsquare/platform';
import { parseKek } from '@propsquare/infrastructure-audit';
import { FakeInvitationSender } from '@propsquare/infrastructure-identity';
import { Worker } from 'bullmq';
import { buildDispatcher } from './composition/build';
import { assertOutboxCoverage } from './dispatcher';
import { startWorkerScheduler } from './scheduler/composition';
import { bookingsScheduledJobs } from './composition/bookings-jobs';
import { receivablesScheduledJobs } from './receivables/jobs';
import { receivablesRunJobs } from './receivables/run-jobs';
import { receivablesWorkerDeps } from './composition/receivables-deps';
import { notificationAttempts } from './bookings/notification-attempts';

/** BIL-06 / BIL-05 / R-01 intervals: operational, not business rules; a run is due once a day on its invoice day. */
const RUN_SCHEDULE_EVERY_MS = 3_600_000;
const RUN_SWEEP_EVERY_MS = 900_000;
const RUN_STALE_AFTER_MS = 1_800_000;
const RECONCILE_EVERY_MS = 86_400_000;

/** ADR-0014: the audit key-encryption key comes from the vault outside development and test (fallback only locally). */
const DEV_KEK = Buffer.alloc(32, 7);
/** M6: the invitation token pepper, shared with the API (AUTH_OTP_PEPPER); the dev default is local only. */
const DEV_PEPPER = 'dev-only-pepper-not-a-secret';
function pepperOf(configured: string | undefined, nodeEnv: string): string {
  if (configured) return configured;
  if (nodeEnv === 'development' || nodeEnv === 'test') return DEV_PEPPER;
  throw new Error('AUTH_OTP_PEPPER must be configured outside development/test');
}
function auditKek(configured: string | undefined, nodeEnv: string): Buffer {
  if (configured) return parseKek(configured);
  if (nodeEnv === 'development' || nodeEnv === 'test') return DEV_KEK;
  throw new Error('AUDIT_KEK must be configured outside development/test');
}

async function main(): Promise<void> {
  const env = loadEnv();
  const stopTelemetry = initTelemetry({
    serviceName: 'propsquare-worker',
    serviceVersion: env.SERVICE_VERSION,
    environment: env.NODE_ENV,
    otlpEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT,
    sentryDsn: env.SENTRY_DSN,
  });
  const logger = createLogger({ service: 'propsquare-worker', version: env.SERVICE_VERSION, level: env.LOG_LEVEL });
  if (!env.DATABASE_SYSTEM_URL) throw new Error('DATABASE_SYSTEM_URL is required by the worker (outbox relay)');

  // ps_system: the relay is cross-tenant and only enumerates (ADR-0004).
  const systemPool = createPool({
    connectionString: env.DATABASE_SYSTEM_URL,
    max: 4,
    applicationName: 'propsquare-relay',
  });
  // m6: fail fast when a registered consumer's source outbox would never be relayed.
  const appPool = createPool({
    connectionString: env.DATABASE_URL,
    max: env.DATABASE_POOL_MAX,
    connectionTimeoutMs: env.DATABASE_POOL_CONNECTION_TIMEOUT_MS,
    applicationName: 'propsquare-worker',
  });
  const dev = env.NODE_ENV === 'development' || env.NODE_ENV === 'test';
  // The delivery adapter for invitations is not configured yet (LG-03, as in the API): the fake logs and drops.
  const invitationSender = new FakeInvitationSender((m) => {
    if (dev) logger.warn({ devOnly: true, role: m.role, token: m.token }, 'DEV invitation token (not sent)');
    else logger.warn({ role: m.role }, 'Invitation delivery adapter not configured');
  });
  const kek = auditKek(env.AUDIT_KEK, env.NODE_ENV);
  // BKG-10 / BKG-04: a job slot must not be shorter than the tick that enqueues it, or a slot would be skipped.
  if (
    Math.min(
      env.BOOKINGS_REMINDER_INTERVAL_MS,
      env.BOOKINGS_HOLD_SWEEP_INTERVAL_MS,
      env.IDEMPOTENCY_PURGE_INTERVAL_MS,
      RUN_SCHEDULE_EVERY_MS,
      RUN_SWEEP_EVERY_MS,
      RECONCILE_EVERY_MS,
    ) < env.SCHEDULER_TICK_MS
  )
    throw new Error(
      'the scheduled job intervals (bookings, receivables runs, reconciliation) must not be shorter than SCHEDULER_TICK_MS',
    );
  const dispatcher = buildDispatcher({
    pool: appPool,
    kek,
    ids: new UuidV7Generator(),
    clock: new SystemClock(),
    pepper: pepperOf(env.AUTH_OTP_PEPPER, env.NODE_ENV),
    invitationSender,
    // OQ-12: the notification port is bound to the fake adapter until the I7 channels exist.
    notifications: new FakeNotificationPort(),
  });
  assertOutboxCoverage(dispatcher.sourceSchemas, env.OUTBOX_SCHEMAS);
  const connection = redisConnectionFromUrl(env.REDIS_URL);
  // m4 / BR-COM-04: the bookings notifier's events are retried 3 times, then dead-lettered.
  const publisher = new BullMqEventPublisher(connection, DOMAIN_EVENTS_QUEUE, { attemptsFor: notificationAttempts });

  const stopRelay = startOutboxRelay({
    systemPool,
    schemas: env.OUTBOX_SCHEMAS,
    publisher,
    intervalMs: env.OUTBOX_RELAY_INTERVAL_MS,
    batchSize: env.OUTBOX_RELAY_BATCH_SIZE,
    onResult: (r) => {
      if (r.error) logger.error({ schema: r.schema, error: r.error }, 'outbox relay batch failed');
      else if (r.published > 0) logger.debug({ schema: r.schema, published: r.published }, 'outbox relayed');
    },
  });

  const worker = new Worker<EventEnvelope>(
    DOMAIN_EVENTS_QUEUE,
    async (job) => {
      const event = EventEnvelopeSchema.parse(job.data) as EventEnvelope;
      const outcome = await dispatcher.dispatch(event);
      const ctx = { eventId: event.id, type: event.type, tenantId: event.tenantId, propertyId: event.propertyId };
      if (outcome.unrouted) logger.debug(ctx, 'event has no consumers');
      else logger.info({ ...ctx, consumers: outcome.handled }, 'event handled');
    },
    { connection, concurrency: 8 },
  );
  const alerts = new LoggingAlertSink(logger);
  const ids = new UuidV7Generator();
  // ADR-0006 scheduled jobs: ticks on the system clock; the job ids make each slot run once across replicas.
  const scheduler = startWorkerScheduler({
    connection,
    appPool,
    systemPool,
    clock: new SystemClock(),
    ids,
    alerts,
    definitions: [
      ...bookingsScheduledJobs({
        kek,
        reminderEveryMs: env.BOOKINGS_REMINDER_INTERVAL_MS,
        holdSweepEveryMs: env.BOOKINGS_HOLD_SWEEP_INTERVAL_MS,
        batchSize: env.BOOKINGS_JOB_BATCH_SIZE,
        idempotencyRetentionMs: env.IDEMPOTENCY_RETENTION_HOURS * 3_600_000,
        idempotencyPurgeEveryMs: env.IDEMPOTENCY_PURGE_INTERVAL_MS,
      }),
      // BIL-06 / R-01: the run scheduler, the stale-posting sweep and the nightly reconciliation (tenant jobs, run per tenant).
      ...receivablesRunJobs(
        {
          scheduleEveryMs: RUN_SCHEDULE_EVERY_MS,
          sweepEveryMs: RUN_SWEEP_EVERY_MS,
          staleAfterMs: RUN_STALE_AFTER_MS,
          reconcileEveryMs: RECONCILE_EVERY_MS,
        },
        receivablesWorkerDeps({ pool: appPool, kek, ids, clock: new SystemClock() }),
        alerts,
      ),
      // ADR-0007: the receivables idempotency keys are purged with the same retention and interval as the bookings keys.
      ...receivablesScheduledJobs({
        batchSize: env.BOOKINGS_JOB_BATCH_SIZE,
        idempotencyRetentionMs: env.IDEMPOTENCY_RETENTION_HOURS * 3_600_000,
        idempotencyPurgeEveryMs: env.IDEMPOTENCY_PURGE_INTERVAL_MS,
      }),
    ],
    tickMs: env.SCHEDULER_TICK_MS,
    onTickError: (error) =>
      alerts.alert('scheduler_tick_failed', { error: error instanceof Error ? error.message : String(error) }),
  });
  worker.on('failed', (job, err) => {
    logger.error(
      { jobId: job?.id, type: job?.name, attempts: job?.attemptsMade, error: err.message },
      'event job failed',
    );
    // H-3: retries exhausted → dead letter + alert. No silent drops (ADR-0006).
    if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) {
      void recordDeadLetter(
        systemPool,
        {
          queue: DOMAIN_EVENTS_QUEUE,
          jobId: String(job.id),
          jobName: job.name,
          tenantId: typeof job.data?.tenantId === 'string' ? job.data.tenantId : null,
          payload: job.data,
          error: err.message,
          attempts: job.attemptsMade,
        },
        { ids, alerts },
      );
    }
  });

  // ADR-0014: keep monthly audit partitions created ahead (daily, and once at start).
  const ensurePartitions = () =>
    systemPool
      .query<{ created: number }>('SELECT audit.ensure_partitions(3) AS created')
      .then((r) => r.rows[0]?.created && logger.info({ created: r.rows[0].created }, 'audit partitions created'))
      .catch((e: unknown) =>
        alerts.alert('audit_partition_maintenance_failed', { error: e instanceof Error ? e.message : String(e) }),
      );
  void ensurePartitions();
  const partitionTimer = setInterval(() => void ensurePartitions(), 24 * 3600 * 1000);

  logger.info({ schemas: env.OUTBOX_SCHEMAS, consumers: dispatcher.eventTypes }, 'worker started');

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'shutting down');
    clearInterval(partitionTimer);
    await stopRelay();
    await scheduler.stop();
    await Promise.allSettled([worker.close(), publisher.close()]);
    await systemPool.end();
    await appPool.end();
    await stopTelemetry();
    process.exit(0);
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((error: unknown) => {
  process.stderr.write(`worker failed to start: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
