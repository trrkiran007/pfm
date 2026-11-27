// The online payment services of the worker (I5 slice 4 fix pass, OQ-141, OQ-143, NFR-13; ADR-0016): the system entry that the
// webhook's backstop consumer and the order sweep call, built over the worker's receivables deps with the receivables key, the
// chosen gateway and the logging monitor. The composition root is the only worker code that imports the actor-less system entry
// of the receivables context (CLAUDE.md sections 4 and 5); the consumer and the job take the built service.
import type { ReceivablesDeps } from '@propsquare/application-receivables';
import { OnlinePaymentSystemEntry } from '@propsquare/application-receivables/system-entry';
import {
  createPaymentGateway,
  LoggingGatewayMonitor,
  ReceiptTokenVault,
  type MonitorAlertSink,
  type MonitorLogger,
  type PaymentGatewayChoice,
} from '@propsquare/infrastructure-receivables';

export function onlinePaymentSystem(
  deps: ReceivablesDeps,
  receivablesKek: Buffer,
  gateway: PaymentGatewayChoice,
  logger: MonitorLogger,
  alerts: MonitorAlertSink,
): OnlinePaymentSystemEntry {
  return new OnlinePaymentSystemEntry(
    deps,
    new ReceiptTokenVault(receivablesKek),
    createPaymentGateway(gateway, deps.gatewaySecrets),
    new LoggingGatewayMonitor(logger, alerts),
  );
}
