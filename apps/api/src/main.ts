// Process bootstrap for the API. Ports are bound to adapters in ./composition/build (CLAUDE.md §4).
import { trustProxyFor } from './http/trust-proxy';
import {
  createLogger,
  createRedis,
  initTelemetry,
  loadEnv,
  pingDatabase,
  pingRedis,
  RedisRateLimiter,
  SystemClock,
  waitForRedisReady,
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
  const { buildServices } = await import('./composition/build.js');

  const clock = new SystemClock();
  const redis = createRedis(env.REDIS_URL);
  const rateLimiter = new RedisRateLimiter(redis);
  const built = await buildServices({ env, logger, clock, rateLimiter });
  // H-5: give Redis a grace period before serving, so early readiness probes do not flap.
  if (!(await waitForRedisReady(redis, env.REDIS_READY_TIMEOUT_MS))) {
    logger.warn(
      { timeoutMs: env.REDIS_READY_TIMEOUT_MS },
      'redis not ready at startup; serving and reporting not_ready',
    );
  }

  const app = await createApp(
    {
      readiness: { database: () => pingDatabase(built.pool), redis: () => pingRedis(redis) },
      info: { service: 'propsquare-api', version: env.SERVICE_VERSION, minClientVersion: env.MIN_CLIENT_VERSION },
      clock,
      services: built.services,
    },
    {
      logger,
      rateLimiter,
      // m6: exactly one hop in production and staging (http/trust-proxy.ts, unit-tested).
      trustProxy: trustProxyFor(env.NODE_ENV),
      corsOrigins: env.CORS_ORIGINS,
      // I5 slice 8 (OQ-101): the fake gateway's local checkout step, bound only in development and test.
      ...(built.fakeCheckout ? { fakeCheckout: { port: built.fakeCheckout, returnOrigins: env.CORS_ORIGINS } } : {}),
    },
  );

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'shutting down');
    await app.close();
    await Promise.allSettled([built.pool.end(), redis.quit()]);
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
