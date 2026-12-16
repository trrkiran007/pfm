// Composition root for the worker process: outbox relay + domain-event consumers (ADR-0006).
import { DOMAIN_EVENTS_QUEUE, RENDER_QUEUE, type EventEnvelope, type RenderRequest } from '@propsquare/contracts';
import {
  BullMqEventPublisher,
  BullMqScheduleQueue,
  createLogger,
  createPool,
  initTelemetry,
  loadEnv,
  LoggingAlertSink,
  redisConnectionFromUrl,
  S3PostUploadSigner,
  startOutboxRelay,
  SystemClock,
  UuidV7Generator,
} from '@propsquare/platform';
import { parseKek } from '@propsquare/infrastructure-audit';
import { messagingChannels, resolveDestinationHmacKey } from '@propsquare/infrastructure-communications';
import { FakeInvitationSender } from '@propsquare/infrastructure-identity';
import type { InvitationSender } from '@propsquare/application-identity';
import {
  LoggingGatewayMonitor,
  parseReceivablesKek,
  paymentGatewayChoice,
  PgReceiptTokenRenderReader,
  ReceiptTokenVault,
} from '@propsquare/infrastructure-receivables';
import { DelayedError, Queue, Worker } from 'bullmq';
import { timedDispatchJobOf } from './communications/delivery-handlers';
import { communicationsScheduledJobs } from './communications/jobs';
import {
  buildDispatcher,
  communicationsWorkerPorts,
  renderServicesOf,
  secretMessageInvitationSender,
  type WorkerDeps,
} from './composition/build';
import { lateBoundInvitationSender, PRODUCTION_WORKER_FLAGS } from './composition/production-wiring';
import { assertVerificationLinkFitsQr } from './render/qr';
import { FanOutPublisher, RenderQueuePublisher, bullMqRenderAdder, renderJobOptions } from './render/publisher';
import { renderDeadLetterOnFailed, renderProcessor } from './render/processor';
import { invoicePdfDeps } from './composition/invoice-pdf';
import { assertOutboxCoverage } from './dispatcher';
import { startWorkerScheduler } from './scheduler/composition';
import { bookingsScheduledJobs, tenantFlagReader } from './composition/bookings-jobs';
import { receivablesScheduledJobs } from './receivables/jobs';
import { receivablesRunJobs } from './receivables/run-jobs';
import { receivablesRunServices } from './composition/receivables-runs';
import { receivablesWorkerDeps } from './composition/receivables-deps';
import { onlinePaymentJobs } from './receivables/online-jobs';
import { onlinePaymentSystem } from './composition/online-payments';
import { deadLetterOnExhausted, domainEventDeadLetterOnFailed, eventProcessor } from './event-processor';
import { stopDocumentWorkers } from './shutdown';

/** ADR-0014: the audit key-encryption key comes from the vault outside development and test (fallback only locally). */
const DEV_KEK = Buffer.alloc(32, 7);
/** M6: the invitation token pepper, shared with the API (AUTH_OTP_PEPPER); the dev default is local only. */
const DEV_PEPPER = 'dev-only-pepper-not-a-secret';
function pepperOf(configured: string | undefined, nodeEnv: string): string {
  if (configured) return configured;
  if (nodeEnv === 'development' || nodeEnv === 'test') return DEV_PEPPER;
  throw new Error('AUTH_OTP_PEPPER must be configured outside development/test');
}
/** I5 slice 4 fix: the receivables key-encryption key's development fallback, the API's (base64 of 32 bytes of 11). */
const DEV_RECEIVABLES_KEK = Buffer.alloc(32, 11).toString('base64');
function refuseMissing(name: string): never {
  throw new Error(`${name} must be configured outside development/test`);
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
  // I7 slice 5 (OQ-331, OQ-343): a member invitation by email goes through SecretMessageCommand (bound below, once the
  // composition exists); a mobile one is shared in person (no WhatsApp before Q-08): the fake logs it and drops.
  const inPersonInvitation = new FakeInvitationSender((m) => {
    if (dev) logger.warn({ devOnly: true, role: m.role, token: m.token }, 'DEV invitation token (not sent)');
    else logger.warn({ role: m.role }, 'Invitation to be shared in person (no channel for a mobile number)');
  });
  const lateInvitations = lateBoundInvitationSender();
  const invitationSender: InvitationSender = lateInvitations.sender;
  const kek = auditKek(env.AUDIT_KEK, env.NODE_ENV);
  // I5 slice 4 fix (OQ-141, OQ-143, m14): the receivables key (gateway secrets, receipt tokens) and the explicit gateway choice.
  const receivablesKek = parseReceivablesKek(
    env.RECEIVABLES_KEK ?? (dev ? DEV_RECEIVABLES_KEK : refuseMissing('RECEIVABLES_KEK')),
  );
  const gatewayChoice = paymentGatewayChoice(env.NODE_ENV, env.PAYMENT_GATEWAY);
  // BKG-10 / BKG-04: a job slot must not be shorter than the tick that enqueues it, or a slot would be skipped.
  if (
    Math.min(
      env.BOOKINGS_REMINDER_INTERVAL_MS,
      env.BOOKINGS_HOLD_SWEEP_INTERVAL_MS,
      env.IDEMPOTENCY_PURGE_INTERVAL_MS,
      env.RUN_SCHEDULE_INTERVAL_MS,
      env.RUN_SWEEP_INTERVAL_MS,
      env.RECONCILE_INTERVAL_MS,
      env.ONLINE_ORDER_SWEEP_INTERVAL_MS,
      env.COMMUNICATIONS_SWEEP_INTERVAL_MS,
    ) < env.SCHEDULER_TICK_MS
  )
    throw new Error(
      'the scheduled job intervals (BOOKINGS_REMINDER_INTERVAL_MS, BOOKINGS_HOLD_SWEEP_INTERVAL_MS, IDEMPOTENCY_PURGE_INTERVAL_MS, RUN_SCHEDULE_INTERVAL_MS, RUN_SWEEP_INTERVAL_MS, RECONCILE_INTERVAL_MS, ONLINE_ORDER_SWEEP_INTERVAL_MS, COMMUNICATIONS_SWEEP_INTERVAL_MS) must not be shorter than SCHEDULER_TICK_MS',
    );
  // I7 slice 3 (COM-01, COM-15, ADR-0018): the email and WhatsApp adapters; fakes only in development and test, fail closed
  // elsewhere when none is configured. The credentials come from the vault through the environment, never from code.
  const messaging = messagingChannels({
    nodeEnv: env.NODE_ENV,
    emailProvider: env.MESSAGING_EMAIL_PROVIDER,
    whatsappProvider: env.MESSAGING_WHATSAPP_PROVIDER,
    concurrency: env.MESSAGING_PROVIDER_CONCURRENCY,
    ses: {
      region: env.SES_REGION,
      from: env.SES_FROM_ADDRESS,
      configurationSet: env.SES_CONFIGURATION_SET,
      accessKeyId: env.SES_ACCESS_KEY_ID,
      secretAccessKey: env.SES_SECRET_ACCESS_KEY,
    },
    smtp: {
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      username: env.SMTP_USERNAME,
      credential: env.SMTP_CREDENTIAL,
      from: env.SMTP_FROM_ADDRESS,
      heloName: env.SMTP_HELO_NAME,
    },
    touchbaze: { baseUrl: env.TOUCHBAZE_BASE_URL, apiKey: env.TOUCHBAZE_API_KEY },
  });
  // BIL-07: the document deps (Chromium and the object store of the S3 settings); the shutdown below closes the browser.
  const documents = invoicePdfDeps(
    {
      endpoint: env.S3_ENDPOINT,
      region: env.S3_REGION,
      bucket: env.S3_BUCKET,
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
      serverSideEncryption: env.S3_SERVER_SIDE_ENCRYPTION,
      clock: new SystemClock(),
    },
    (line) => logger.info(line),
    env.WEB_BASE_URL,
  );
  const alerts = new LoggingAlertSink(logger);
  // Architect m5 (RCT-08): refuse to start when the longest verification link of this web origin cannot be drawn as the QR.
  assertVerificationLinkFitsQr(env.WEB_BASE_URL);
  // I5 slice 4 fix (OQ-141, OQ-143, ADR-0016): the online payment system entry: the webhook's backstop and the order sweep.
  const onlineDeps = receivablesWorkerDeps({
    pool: appPool,
    kek,
    ids: new UuidV7Generator(),
    clock: new SystemClock(),
    receivablesKek,
  });
  const onlinePayments = onlinePaymentSystem(onlineDeps, receivablesKek, gatewayChoice, logger, alerts);
  const connection = redisConnectionFromUrl(env.REDIS_URL);
  // R25 M4: a deferred intake asks for its tenant's preference backfill on the scheduler's queue (one job id per tenant).
  const backfillQueue = new BullMqScheduleQueue(connection);
  const composition: WorkerDeps = {
    pool: appPool,
    // R28 M1, R29 nit, OQ-381: the communications platform jobs call their definer functions on ps_system.
    systemPool,
    // R67 (T-n1): outside development and test the composition refuses to start without systemPool.
    nodeEnv: env.NODE_ENV,
    backfillQueue,
    kek,
    ids: new UuidV7Generator(),
    clock: new SystemClock(),
    pepper: pepperOf(env.AUTH_OTP_PEPPER, env.NODE_ENV),
    // R32 m7: the dedicated destination HMAC key outside development and test (refuses to start without it).
    destinationKey: resolveDestinationHmacKey({
      key: env.COMMUNICATIONS_DESTINATION_HMAC_KEY,
      keyVersion: env.COMMUNICATIONS_DESTINATION_HMAC_KEY_VERSION,
      pepper: pepperOf(env.AUTH_OTP_PEPPER, env.NODE_ENV),
      nodeEnv: env.NODE_ENV,
    }),
    invitationSender,
    // I7 slice 3 (ADR-0018): the notifiers write notice requests; Communications dispatches them through these adapters.
    messaging,
    // BIL-07: the invoice PDF consumer renders to the object store of the S3 settings (API-07).
    invoicePdf: documents,
    // I7 slice 7 fix (R50 M1, OQ-422): the announcement uploads live in the API's signed-upload bucket (the same S3 settings);
    // the hourly purge removes the objects of uploads never confirmed. Locally without S3 the API keeps uploads in memory, so
    // there is nothing to purge and no port is bound.
    ...(env.S3_ENDPOINT || (env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test')
      ? {
          announcementObjects: new S3PostUploadSigner({
            endpoint: env.S3_ENDPOINT,
            region: env.S3_REGION,
            bucket: env.S3_BUCKET,
            accessKeyId: env.S3_ACCESS_KEY_ID,
            secretAccessKey: env.S3_SECRET_ACCESS_KEY,
            serverSideEncryption: env.S3_SERVER_SIDE_ENCRYPTION,
          }),
        }
      : {}),
    gatewayEvents: onlinePayments,
    // I5 slice 6 (RCT-08, OQ-120): only the receipt renderer unseals a receipt's token; the link is on the web origin.
    receiptTokens: new PgReceiptTokenRenderReader(appPool, new ReceiptTokenVault(receivablesKek)),
    webBaseUrl: env.WEB_BASE_URL,
    // m4 / NFR-13: a first receipt render later than 60 seconds after issue alerts (receipt_render_slow).
    alerts,
    sagaMonitor: new LoggingGatewayMonitor(logger, alerts),
    // I6 slice 4 (ADR-0006 steps 4 to 6): the paid booking saga's consumers; I7 slice 5 (COM-02, OQ-91, OQ-261, OQ-321, OQ-332):
    // the consumers of the completed catalogue.
    ...PRODUCTION_WORKER_FLAGS,
  };
  lateInvitations.bind(secretMessageInvitationSender(composition, { inPerson: inPersonInvitation }));
  const dispatcher = buildDispatcher(composition);
  assertOutboxCoverage(dispatcher.sourceSchemas, env.OUTBOX_SCHEMAS);
  // m4 / BR-COM-04 / slice 7 prep: the job of an event gets the largest retry budget of its consumers; each consumer keeps its own.
  const publisher = new BullMqEventPublisher(connection, DOMAIN_EVENTS_QUEUE, {
    attemptsFor: (type) => dispatcher.attemptsFor(type),
    // I7 slice 8 fix (R54): a held message's dispatch waits until its hold ends (the sweep stays the safety net).
    timedJobOf: (e) => timedDispatchJobOf(e, Date.now()),
  });
  // I5 slice 0 (BIL-07, ADR-0006): the relay feeds the render queue from the same outbox rows, keyed by the event id.
  const renderQueue = new Queue(RENDER_QUEUE, { connection, defaultJobOptions: renderJobOptions() });

  const stopRelay = startOutboxRelay({
    systemPool,
    schemas: env.OUTBOX_SCHEMAS,
    publisher: new FanOutPublisher([publisher, new RenderQueuePublisher(bullMqRenderAdder(renderQueue))]),
    intervalMs: env.OUTBOX_RELAY_INTERVAL_MS,
    batchSize: env.OUTBOX_RELAY_BATCH_SIZE,
    onResult: (r) => {
      if (r.error) logger.error({ schema: r.schema, error: r.error }, 'outbox relay batch failed');
      else if (r.published > 0) logger.debug({ schema: r.schema, published: r.published }, 'outbox relayed');
    },
  });

  const ids = new UuidV7Generator();
  const recordExhausted = deadLetterOnExhausted({ systemPool, queue: DOMAIN_EVENTS_QUEUE, ids, alerts });
  // I5 slice 0 (BIL-07, BIL-13): the render queue; a render that exhausts its attempts is dead-lettered once and alerted.
  const renderServices = renderServicesOf(composition);
  const renderWorker = new Worker<RenderRequest>(
    RENDER_QUEUE,
    renderProcessor({
      invoices: renderServices.invoices,
      statements: renderServices.statements,
      receipts: renderServices.receipts,
      log: (line) => logger.info(line),
    }),
    { connection, concurrency: 2 },
  );
  renderWorker.on('failed', renderDeadLetterOnFailed({ systemPool, ids, alerts }));
  // Each consumer keeps its own retry budget; an exhausted consumer is dead-lettered alone (BR-COM-04, ADR-0006).
  const processEvent = eventProcessor({
    dispatcher,
    onExhausted: async (exhausted) => {
      logger.error(
        {
          eventId: exhausted.event.id,
          type: exhausted.event.type,
          consumer: exhausted.consumer,
          attempts: exhausted.attempts,
        },
        'consumer exhausted its retries',
      );
      await recordExhausted(exhausted);
    },
    // I5 slice 9 fix (C9): an event no consumer here handles is logged (ids and type), never acknowledged without a trace.
    onUnrouted: (e) => logger.info(e, 'event has no consumer in this worker'),
  });
  const worker = new Worker<EventEnvelope>(
    DOMAIN_EVENTS_QUEUE,
    async (job, token) => {
      // R25 M4: the deferrals already made ride in the job data (the envelope parse ignores the extra key).
      const deferrals = Number((job.data as { deferrals?: unknown }).deferrals ?? 0) || 0;
      let deferred = false;
      await processEvent({
        data: job.data,
        attemptsStarted: job.attemptsStarted,
        deferrals,
        defer: async (delayMs) => {
          await job.updateData({ ...job.data, deferrals: deferrals + 1 } as EventEnvelope);
          await job.moveToDelayed(Date.now() + delayMs, token);
          deferred = true;
        },
      }).catch((error: unknown) => {
        // A deferred job waits in the delayed set: BullMQ counts no failed attempt and runs no 'failed' hook (no dead letter).
        if (deferred) throw new DelayedError();
        throw error;
      });
    },
    { connection, concurrency: 8 },
  );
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
        // I6 slice 5 fix F7 (NFR-13): the pending-at-start sweep alerts a refund no decision names an account for.
        ...(composition.sagaMonitor ? { monitor: composition.sagaMonitor } : {}),
        idempotencyRetentionMs: env.IDEMPOTENCY_RETENTION_HOURS * 3_600_000,
        idempotencyPurgeEveryMs: env.IDEMPOTENCY_PURGE_INTERVAL_MS,
        // I6 slice 8 (OQ-220): the deposit sweep runs only for a tenant whose bkg.deposit_release is off.
        flags: tenantFlagReader({ pool: appPool, kek, ids, clock: new SystemClock() }),
        // F9 (arch m4): the deposit sweep opens its own tenant transactions on the runtime pool, after it reads the flag.
        pool: appPool,
      }),
      // BIL-06 / R-01: the run scheduler, the stale-posting sweep and the nightly reconciliation (tenant jobs, run per tenant).
      ...receivablesRunJobs(
        {
          scheduleEveryMs: env.RUN_SCHEDULE_INTERVAL_MS,
          sweepEveryMs: env.RUN_SWEEP_INTERVAL_MS,
          staleAfterMs: env.RUN_STALE_AFTER_MS,
          reconcileEveryMs: env.RECONCILE_INTERVAL_MS,
        },
        receivablesRunServices(receivablesWorkerDeps({ pool: appPool, kek, ids, clock: new SystemClock() }), alerts),
      ),
      // OQ-141 / NFR-13: online orders past their window are asked of the gateway; unprocessed webhook events are alerted.
      ...onlinePaymentJobs({ sweepEveryMs: env.ONLINE_ORDER_SWEEP_INTERVAL_MS }, onlinePayments),
      // ADR-0007: the receivables idempotency keys are purged with the same retention and interval as the bookings keys.
      ...receivablesScheduledJobs({
        batchSize: env.BOOKINGS_JOB_BATCH_SIZE,
        idempotencyRetentionMs: env.IDEMPOTENCY_RETENTION_HOURS * 3_600_000,
        idempotencyPurgeEveryMs: env.IDEMPOTENCY_PURGE_INTERVAL_MS,
      }),
      // R15 (OQ-360): the one-shot preference backfill of members created before I7 slice 2 (per tenant, idempotent).
      // I7 slice 3 (BR-COM-04, R20 / OQ-365): the delivery sweep (retries due, lost queued events) and the daily usage check.
      ...(() => {
        const ports = communicationsWorkerPorts(composition);
        return communicationsScheduledJobs({
          backfill: ports.backfill,
          delivery: {
            sweepEveryMs: env.COMMUNICATIONS_SWEEP_INTERVAL_MS,
            sweep: ports.dispatch,
            usage: ports.usageCheck,
          },
          // I7 slice 4 (ADR-0018): callbacks still unmatched after the stored grace period are alerted (webhook_unmatched).
          // R28 M1: it re-matches first; R30 / OQ-381: the daily retention purge of callbacks.
          callbacks: { unmatched: ports.unmatchedCheck, purge: ports.callbackPurge },
          // R32 m8: the daily 90-day purge of secret_message rows (ps_system).
          secretMessages: { purge: ports.secretMessagePurge },
          // I7 slice 6 (COM-03): the dues reminders (per tenant, every 5 minutes; each property once a day at its send time).
          reminders: ports.reminders,
          // I7 slice 7 (COM-04): the scheduled announcements (per tenant, every 5 minutes; catch-up and stopped fan-outs).
          announcements: ports.announcements,
          // I7 slice 7 fix (R50 M1, OQ-422): the hourly purge of uploads never confirmed within 24 hours.
          announcementUploads: ports.announcementUploadPurge,
        });
      })(),
    ],
    tickMs: env.SCHEDULER_TICK_MS,
    onTickError: (error) =>
      alerts.alert('scheduler_tick_failed', { error: error instanceof Error ? error.message : String(error) }),
  });
  const domainEventFailedHook = domainEventDeadLetterOnFailed({ systemPool, ids, alerts });
  worker.on('failed', (job, err) => {
    logger.error(
      { jobId: job?.id, type: job?.name, attempts: job?.attemptsMade, error: err.message },
      'event job failed',
    );
    // H-3 / I5 slice 1 A1: retries exhausted → dead letter (envelope ids only) + alert; a job still retrying is not dead-lettered.
    domainEventFailedHook(job, err);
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
    await backfillQueue.close();
    // BIL-07: the headless browser is closed with the workers, so the process does not exit with Chromium running.
    await stopDocumentWorkers({ worker, renderWorker, renderQueue, publisher, documents });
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
