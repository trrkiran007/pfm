import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { NodeSDK } from '@opentelemetry/sdk-node';
import * as Sentry from '@sentry/node';

export interface TelemetryOptions {
  serviceName: string;
  serviceVersion: string;
  environment: string;
  otlpEndpoint?: string;
  sentryDsn?: string;
}

/**
 * Start OpenTelemetry tracing and Sentry error tracking when configured (NFR-13, ADR-0010).
 * Both are no-ops when their endpoint/DSN is absent (local and tests). Must run before the app
 * imports instrumented libraries. Returns a shutdown function.
 */
export function initTelemetry(opts: TelemetryOptions): () => Promise<void> {
  const stops: Array<() => Promise<unknown>> = [];

  if (opts.otlpEndpoint) {
    process.env.OTEL_SERVICE_NAME ??= opts.serviceName;
    const sdk = new NodeSDK({
      traceExporter: new OTLPTraceExporter({ url: `${opts.otlpEndpoint.replace(/\/$/, '')}/v1/traces` }),
      instrumentations: [getNodeAutoInstrumentations({ '@opentelemetry/instrumentation-fs': { enabled: false } })],
    });
    sdk.start();
    stops.push(() => sdk.shutdown());
  }

  if (opts.sentryDsn) {
    Sentry.init({
      dsn: opts.sentryDsn,
      environment: opts.environment,
      release: `${opts.serviceName}@${opts.serviceVersion}`,
      sendDefaultPii: false,
      tracesSampleRate: 0,
      beforeSend(event) {
        // OQ-17: strict scrubbing — no request bodies, cookies, headers or user identity.
        if (event.request) {
          delete event.request.data;
          delete event.request.cookies;
          delete event.request.headers;
          delete event.request.query_string;
        }
        delete event.user;
        return event;
      },
    });
    stops.push(() => Sentry.close(2_000));
  }

  return async () => {
    await Promise.allSettled(stops.map((s) => s()));
  };
}
