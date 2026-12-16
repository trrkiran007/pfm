import {
  RECEIVABLES_CATALOGUE_NOTIFIER_CONSUMER,
  type ReceivablesCatalogueNotifier,
} from '@propsquare/application-receivables';
import type { z } from '@propsquare/contracts';
import {
  CHEQUE_BOUNCED_V1,
  ChequeBouncedPayloadSchema,
  PAYMENT_CONFIRMATION_REQUESTED_V1,
  PAYMENT_FAILED_V1,
  PAYMENT_REVERSAL_REQUESTED_V1,
  PAYMENT_REVERSED_V1,
  parseEventPayloadLeniently,
  PaymentConfirmationRequestedPayloadSchema,
  PaymentFailedPayloadSchema,
  PaymentReversalRequestedPayloadSchema,
  PaymentReversedPayloadSchema,
  RUN_AWAITING_APPROVAL_V1,
  RUN_FAILED_V1,
  RUN_POSTED_V1,
  RunAwaitingApprovalPayloadSchema,
  RunFailedPayloadSchema,
  RunPostedPayloadSchema,
  type EventEnvelope,
} from '@propsquare/contracts';
import { NOTIFICATION_ATTEMPTS } from '../bookings/notification-attempts';
import type { EventHandler } from '../dispatcher';

type Base = { readonly eventId: string; readonly tenantId: string; readonly propertyId: string };
/** R32 m5: a route is typed against its own contract schema; nothing is cast through a shared field bag. */
type Route = {
  readonly type: string;
  /** The parsed call, or null when the payload does not match the route's schema. */
  readonly prepare: (payload: unknown) => ((n: ReceivablesCatalogueNotifier, base: Base) => Promise<unknown>) | null;
};
function route<S extends z.ZodTypeAny>(
  type: string,
  schema: S,
  call: (n: ReceivablesCatalogueNotifier, b: Base, p: z.infer<S>) => Promise<unknown>,
): Route {
  return {
    type,
    prepare: (payload) => {
      const parsed = parseEventPayloadLeniently(schema, payload);
      return parsed.success ? (n, b) => call(n, b, parsed.data) : null;
    },
  };
}

/** The routes in the notifier's order (ReceivablesCatalogueNotifier.eventTypes); each forwards ids, dates and paise only. */
const ROUTES: readonly Route[] = [
  route(PAYMENT_FAILED_V1, PaymentFailedPayloadSchema, (n, b, p) =>
    n.handlePaymentFailed({
      ...b,
      payload: { paymentId: p.paymentId, amountMinor: p.amountMinor, failedOn: p.failedOn },
    }),
  ),
  route(CHEQUE_BOUNCED_V1, ChequeBouncedPayloadSchema, (n, b, p) =>
    n.handleChequeBounced({
      ...b,
      payload: { paymentId: p.paymentId, accountId: p.accountId, amountMinor: p.amountMinor },
    }),
  ),
  route(PAYMENT_REVERSED_V1, PaymentReversedPayloadSchema, (n, b, p) =>
    n.handlePaymentReversed({
      ...b,
      payload: { paymentId: p.paymentId, accountId: p.accountId, amountMinor: p.amountMinor },
    }),
  ),
  route(RUN_AWAITING_APPROVAL_V1, RunAwaitingApprovalPayloadSchema, (n, b, p) =>
    n.handleRunEvent('awaiting_approval', { ...b, payload: { runId: p.runId } }),
  ),
  route(RUN_POSTED_V1, RunPostedPayloadSchema, (n, b, p) =>
    n.handleRunEvent('posted', { ...b, payload: { runId: p.runId } }),
  ),
  route(RUN_FAILED_V1, RunFailedPayloadSchema, (n, b, p) =>
    n.handleRunEvent('failed', { ...b, payload: { runId: p.runId } }),
  ),
  // OQ-393 (R35): the approvals the payment needs choose the audience (approverRolesFor).
  route(PAYMENT_CONFIRMATION_REQUESTED_V1, PaymentConfirmationRequestedPayloadSchema, (n, b, p) =>
    n.handleConfirmationRequested({
      ...b,
      payload: {
        paymentId: p.paymentId,
        accountId: p.accountId,
        amountMinor: p.amountMinor,
        paymentDate: p.paymentDate,
        approvals: p.approvals,
      },
    }),
  ),
  route(PAYMENT_REVERSAL_REQUESTED_V1, PaymentReversalRequestedPayloadSchema, (n, b, p) =>
    n.handleReversalRequested({
      ...b,
      payload: { paymentId: p.paymentId, requestId: p.requestId, accountId: p.accountId, amountMinor: p.amountMinor },
    }),
  ),
];

/**
 * I7 slice 5 (COM-02, OQ-91, OQ-321, OQ-332): one handler per receivables event of the completed catalogue, on the receivables
 * catalogue notifier's own consumer and the notifier's retry budget (BR-COM-04). The payload is parsed leniently (OQ-128); a
 * malformed one, or one without its property, throws so the queue retries it and then dead-letters it.
 */
class ReceivablesCatalogueHandler implements EventHandler {
  readonly consumer = RECEIVABLES_CATALOGUE_NOTIFIER_CONSUMER;
  readonly attempts = NOTIFICATION_ATTEMPTS;
  readonly eventType: string;

  constructor(
    private readonly route: Route,
    private readonly notifier: ReceivablesCatalogueNotifier,
  ) {
    this.eventType = route.type;
  }

  async handle(event: EventEnvelope): Promise<void> {
    const run = this.route.prepare(event.payload);
    if (!run) throw new Error(`malformed ${this.eventType} payload for event ${event.id}`);
    if (event.propertyId === null) throw new Error(`a ${this.eventType} event must name its property`);
    await run(this.notifier, { eventId: event.id, tenantId: event.tenantId, propertyId: event.propertyId });
  }
}

export function receivablesCatalogueHandlers(notifier: ReceivablesCatalogueNotifier): EventHandler[] {
  return ROUTES.map((r) => new ReceivablesCatalogueHandler(r, notifier));
}
