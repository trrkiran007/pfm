// Composition root for the API process: the only place ports are bound to adapters (CLAUDE.md §4).
import {
  createLogger,
  createPool,
  createRedis,
  initTelemetry,
  loadEnv,
  pingDatabase,
  pingRedis,
  SystemClock,
} from '@propsquare/platform';

async function main(): Promise<void> {
  const env = loadEnv();
  const stopTelemetry = initTelemetry({
    serviceName: 'propsquare-api',
    serviceVersion: env.SERVICE_VERSION,
    environment: env.NODE_ENV,
    otlpEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT,
    sentryDsn: env.SENTRY_DSN,
  });
  const logger = createLogger({ service: 'propsquare-api', version: env.SERVICE_VERSION, level: env.LOG_LEVEL });

  // Imported after telemetry so instrumentation can patch http/express/pg.
  const { createApp } = await import('./create-app.js');

  const pool = createPool({
    connectionString: env.DATABASE_URL,
    max: env.DATABASE_POOL_MAX,
    applicationName: 'propsquare-api',
  });
  const redis = createRedis(env.REDIS_URL);

  const app = await createApp(
    {
      readiness: { database: () => pingDatabase(pool), redis: () => pingRedis(redis) },
      info: { service: 'propsquare-api', version: env.SERVICE_VERSION, minClientVersion: env.MIN_CLIENT_VERSION },
      clock: new SystemClock(),
    },
    { logger },
  );

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'shutting down');
    await app.close();
    await Promise.allSettled([pool.end(), redis.quit()]);
    await stopTelemetry();
    process.exit(0);
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  await app.listen(env.API_PORT);
  logger.info({ port: env.API_PORT }, 'api listening');
}

main().catch((error: unknown) => {
  process.stderr.write(`api failed to start: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
