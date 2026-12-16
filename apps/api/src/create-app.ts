import 'reflect-metadata';
import type { IncomingMessage } from 'node:http';
import { VersioningType, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { Logger, RateLimiter } from '@propsquare/platform';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { authRateLimit } from './http/rate-limit.middleware';
import { pinoHttp } from 'pino-http';
import { AppModule, type AppDependencies } from './app.module';
import { clientVersionMiddleware } from './http/client-version';
import { boundedPublicBody } from './http/public-body';
import { FAKE_CHECKOUT_PATH, fakeCheckoutHandler, type FakeCheckoutPort } from './http/fake-checkout';
import { ErrorEnvelopeFilter } from './http/error-envelope.filter';
import { requestIdMiddleware, requestIdOf } from './http/request-id';

/**
 * I5 slice 4 (PAY-03, ADR-0016; fix OQ-143): the Razorpay webhook route of a tenant's credential. Its body is kept as the exact
 * bytes (the signature covers them), up to 256 KB, whatever the content type.
 */
const RAZORPAY_WEBHOOK_PATH = /^\/api\/v1\/webhooks\/payments\/razorpay\/[^/?]+\/[^/?]+\/?(\?|$)/;

/** I7 slice 4 (COM-07, COM-15, ADR-0018): the messaging provider webhook; its signature covers the exact bytes too. */
const MESSAGING_WEBHOOK_PATH = /^\/api\/v1\/webhooks\/messaging\/[^/?]+\/?(\?|$)/;

/** C3: the invoice run preview route (BIL-05, BIL-08), with or without a query string, and nothing beneath it. */
const INVOICE_RUN_PREVIEW_PATH = /^\/api\/v1\/properties\/[^/]+\/invoice-runs\/?(\?|$)/;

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
    /**
     * I5 slice 8 (OQ-101): the fake gateway's local checkout step, bound by the composition root only with the fake gateway
     * (development and test); the browser returns only to these web origins.
     */
    fakeCheckout?: { readonly port: FakeCheckoutPort; readonly returnOrigins: readonly string[] };
  } = {},
): Promise<INestApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(deps), {
    logger: false,
    bufferLogs: false,
    // The body parsers are registered below, after the request id, so a body-parser refusal (413, malformed JSON)
    // carries the real request id (CLAUDE.md section 8, API-02).
    bodyParser: false,
  });
  // Client IPs for audit and rate limits come from the ingress (one proxy hop in LKE).
  app.set('trust proxy', opts.trustProxy ?? false);
  app.use(requestIdMiddleware);
  // The default JSON and form parsers Nest installs, then the I2 registry CSV import: raw text bodies for text/csv only,
  // up to 2 MB (JSON keeps the default limit).
  // C3 / BIL-08: a preview of an invoice run may carry 5,000 targets, so that one route takes a 1 MB JSON body (the
  // documented maximum of 5,000 targets is not refused as too large). Every other route keeps the default limit. The
  // first parser that reads the body marks it parsed, so the default parser below then skips it.
  // OQ-160 / F4: the public verification reads its own bounded body first, so no parser refuses it (no 400 or 413).
  app.use(boundedPublicBody());
  // PAY-03: the webhook's raw body first, so no JSON parser touches it before its signature is checked.
  app.useBodyParser('raw', {
    limit: '256kb',
    type: (req: IncomingMessage) =>
      req.method === 'POST' &&
      (RAZORPAY_WEBHOOK_PATH.test(req.url ?? '') || MESSAGING_WEBHOOK_PATH.test(req.url ?? '')),
  });
  app.useBodyParser('json', {
    limit: '1mb',
    type: (req: IncomingMessage) =>
      req.method === 'POST' &&
      INVOICE_RUN_PREVIEW_PATH.test(req.url ?? '') &&
      /^application\/json\b/.test(req.headers['content-type'] ?? ''),
  });
  app.useBodyParser('json');
  app.useBodyParser('urlencoded', { extended: true });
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
  const services = deps.services;
  if (opts.fakeCheckout && services) {
    // Outside /api/v1 (no part of the public API); the webhook goes through the use case the webhook route calls.
    app.use(
      FAKE_CHECKOUT_PATH,
      fakeCheckoutHandler({
        port: opts.fakeCheckout.port,
        returnOrigins: opts.fakeCheckout.returnOrigins,
        deliver: (delivery, meta) => services.receivables.online.handleWebhook(delivery, meta),
      }),
    );
  }
  if (opts.rateLimiter) app.use(authRateLimit(opts.rateLimiter));

  // I5 slice 4 (ADR-0016; fix OQ-143): the payment webhook is served at /api/v1/webhooks/payments/razorpay/{tenantId}/{credentialId},
  // the path the contract publishes (razorpayWebhookPath); no route is served at the root any more.
  app.setGlobalPrefix('api');
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  app.useGlobalFilters(
    new ErrorEnvelopeFilter((error, requestId) => opts.logger?.error({ err: error, requestId }, 'unhandled error')),
  );
  app.enableShutdownHooks();
  return app;
}
