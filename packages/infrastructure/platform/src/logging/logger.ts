import pino, { type Logger, type LoggerOptions } from 'pino';

export type { Logger } from 'pino';

/**
 * Keys that may carry personal data or secrets. Redacted wherever they appear in a log object
 * (NFR-13, CLAUDE.md §10: no PII in logs). Log ids, not people.
 */
export const REDACT_PATHS = [
  'password',
  'otp',
  'token',
  'accessToken',
  'refreshToken',
  'authorization',
  'cookie',
  'email',
  'mobile',
  'phone',
  'name',
  'address',
  'secret',
  'apiKey',
  '*.password',
  '*.otp',
  '*.token',
  '*.accessToken',
  '*.refreshToken',
  '*.authorization',
  '*.cookie',
  '*.email',
  '*.mobile',
  '*.phone',
  '*.name',
  '*.address',
  '*.secret',
  '*.apiKey',
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["idempotency-key"]',
  'res.headers["set-cookie"]',
];

export function createLogger(opts: {
  service: string;
  version: string;
  level?: string;
  destination?: pino.DestinationStream;
}): Logger {
  const options: LoggerOptions = {
    level: opts.level ?? 'info',
    base: { service: opts.service, version: opts.version },
    messageKey: 'message',
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: REDACT_PATHS, censor: '[redacted]' },
    formatters: { level: (label) => ({ level: label }) },
  };
  return opts.destination ? pino(options, opts.destination) : pino(options);
}

/** Fields every request/job log line carries (NFR-13). */
export interface LogContext {
  requestId?: string;
  traceId?: string;
  tenantId?: string;
  propertyId?: string;
}
