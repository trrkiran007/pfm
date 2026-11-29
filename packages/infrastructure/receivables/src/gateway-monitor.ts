import type { GatewayMonitor } from '@propsquare/application-receivables';

/** The structured logger the monitor writes to (pino's shape). */
export interface MonitorLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

/** The alert sink of the platform (logs plus Sentry, H-3). */
export interface MonitorAlertSink {
  alert(name: string, context: Readonly<Record<string, unknown>>): void;
}

/**
 * NFR-13 / ADR-0010: the payment metrics as structured log lines (`metric: <name>`, counted by the log-based metric rules) and
 * the alerts through the platform sink. Ids and outcomes only; the attributes never carry an amount of a person, a name, a token
 * or a secret.
 */
export class LoggingGatewayMonitor implements GatewayMonitor {
  constructor(
    private readonly logger: MonitorLogger,
    private readonly alerts: MonitorAlertSink,
  ) {}

  count(metric: string, attrs: Readonly<Record<string, string>>): void {
    this.logger.info({ metric, value: 1, ...attrs }, `METRIC ${metric}`);
  }

  alert(name: string, attrs: Readonly<Record<string, string>>): void {
    this.alerts.alert(name, attrs);
  }
}
