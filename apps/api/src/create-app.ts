import 'reflect-metadata';
import { VersioningType, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { Logger, RateLimiter } from '@propsquare/platform';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { authRateLimit } from './http/rate-limit.middleware';
import { pinoHttp } from 'pino-http';
import { AppModule, type AppDependencies } from './app.module';
import { clientVersionMiddleware } from './http/client-version';
import { ErrorEnvelopeFilter } from './http/error-envelope.filter';
import { requestIdMiddleware, requestIdOf } from './http/request-id';

/**
 * Build the HTTP app with all cross-cutting concerns. Used by main.ts and by Supertest tests, so tests
 * exercise exactly the production pipeline with injected dependencies.
 */
export async function createApp(
  deps: AppDependencies,
  opts: {
    logger?: Logger;
    rateLimiter?: RateLimiter;
    trustProxy?: boolean | number;
    corsOrigins?: readonly string[];
  } = {},
): Promise<INestApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(deps), {
    logger: false,
    bufferLogs: false,
  });
  // Client IPs for audit and rate limits come from the ingress (one proxy hop in LKE).
  app.set('trust proxy', opts.trustProxy ?? false);
  // I2 registry CSV import: raw text bodies for text/csv only, up to 2 MB (JSON keeps the default limit).
  app.useBodyParser('text', { type: 'text/csv', limit: '2mb' });

  // API-02: token auth, no cookies — so CORS never needs credentials.
  if (opts.corsOrigins?.length) {
    app.enableCors({
      origin: [...opts.corsOrigins],
      credentials: false,
      allowedHeaders: [
        'authorization',
        'content-type',
        'x-client-version',
        'x-client-platform',
        'x-request-id',
        'idempotency-key',
      ],
      exposedHeaders: ['x-request-id', 'retry-after'],
      maxAge: 600,
    });
  }
  app.use(requestIdMiddleware);
  if (opts.logger) {
    app.use(
      pinoHttp({
        logger: opts.logger,
        genReqId: (req, res) => requestIdOf(req as never) ?? String(res.getHeader('x-request-id')),
        customProps: (req) => ({ requestId: requestIdOf(req as never) }),
        // Never log bodies or headers (PII, tokens): method, url, status and timing only.
        serializers: {
          req: (req: { method: string; url: string }) => ({ method: req.method, url: req.url }),
          res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
        },
      }),
    );
  }
  app.use(clientVersionMiddleware(deps.info.minClientVersion));
  if (opts.rateLimiter) app.use(authRateLimit(opts.rateLimiter));

  // Webhooks stay at the root (section 11) and are not versioned by the client's API version.
  app.setGlobalPrefix('api', { exclude: ['webhooks/{*path}'] });
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  app.useGlobalFilters(
    new ErrorEnvelopeFilter((error, requestId) => opts.logger?.error({ err: error, requestId }, 'unhandled error')),
  );
  app.enableShutdownHooks();
  return app;
}
