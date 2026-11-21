// Composition root for the worker process: outbox relay + domain-event consumers (ADR-0006).
import { DOMAIN_EVENTS_QUEUE, EventEnvelopeSchema, type EventEnvelope } from '@propsquare/contracts';
import {
  BullMqEventPublisher,
  createLogger,
  createPool,
  initTelemetry,
  loadEnv,
  LoggingAlertSink,
  recordDeadLetter,
  redisConnectionFromUrl,
  startOutboxRelay,
  UuidV7Generator,
} from '@propsquare/platform';
import { Worker } from 'bullmq';
import { EventDispatcher } from './dispatcher';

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
  const connection = redisConnectionFromUrl(env.REDIS_URL);
  const publisher = new BullMqEventPublisher(connection);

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

  const dispatcher = new EventDispatcher();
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
    await Promise.allSettled([worker.close(), publisher.close()]);
    await systemPool.end();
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
