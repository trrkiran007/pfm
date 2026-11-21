import * as Sentry from '@sentry/node';
import type { Logger } from 'pino';
import type { AlertSink } from './outbox/dead-letter';

/** H-3: alerts become structured error logs with `alert: true` (log-based alert rules) and Sentry messages. */
export class LoggingAlertSink implements AlertSink {
  constructor(private readonly logger: Logger) {}

  alert(name: string, context: Readonly<Record<string, unknown>>): void {
    this.logger.error({ alert: true, alertName: name, ...context }, `ALERT ${name}`);
    Sentry.captureMessage(`ALERT ${name}`, { level: 'error', tags: { alert: name } });
  }
}
