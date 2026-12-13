import {
  RECEIVABLES_CATALOGUE_NOTIFIER_CONSUMER,
  type ReceivablesCatalogueNotifier,
} from '@propsquare/application-receivables';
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
/** The parsed payload fields the routes forward (each schema requires the ones its route reads). */
type Fields = Readonly<
  Record<'paymentId' | 'accountId' | 'amountMinor' | 'failedOn' | 'runId' | 'requestId' | 'paymentDate', string>
>;
type Route = {
  readonly type: string;
  readonly schema: Parameters<typeof parseEventPayloadLeniently>[0];
  readonly call: (n: ReceivablesCatalogueNotifier, base: Base, p: Fields) => Promise<unknown>;
};

/** The routes in the notifier's order (ReceivablesCatalogueNotifier.eventTypes); each forwards ids, dates and paise only. */
const ROUTES: readonly Route[] = [
  {
    type: PAYMENT_FAILED_V1,
    schema: PaymentFailedPayloadSchema,
    call: (n, b, p) =>
      n.handlePaymentFailed({
        ...b,
        payload: { paymentId: p.paymentId, amountMinor: p.amountMinor, failedOn: p.failedOn },
      }),
  },
  {
    type: CHEQUE_BOUNCED_V1,
    schema: ChequeBouncedPayloadSchema,
    call: (n, b, p) =>
      n.handleChequeBounced({
        ...b,
        payload: { paymentId: p.paymentId, accountId: p.accountId, amountMinor: p.amountMinor },
      }),
  },
  {
    type: PAYMENT_REVERSED_V1,
    schema: PaymentReversedPayloadSchema,
    call: (n, b, p) =>
      n.handlePaymentReversed({
        ...b,
        payload: { paymentId: p.paymentId, accountId: p.accountId, amountMinor: p.amountMinor },
      }),
  },
  {
    type: RUN_AWAITING_APPROVAL_V1,
    schema: RunAwaitingApprovalPayloadSchema,
    call: (n, b, p) => n.handleRunEvent('awaiting_approval', { ...b, payload: { runId: p.runId } }),
  },
  {
    type: RUN_POSTED_V1,
    schema: RunPostedPayloadSchema,
    call: (n, b, p) => n.handleRunEvent('posted', { ...b, payload: { runId: p.runId } }),
  },
  {
    type: RUN_FAILED_V1,
    schema: RunFailedPayloadSchema,
    call: (n, b, p) => n.handleRunEvent('failed', { ...b, payload: { runId: p.runId } }),
  },
  {
    type: PAYMENT_CONFIRMATION_REQUESTED_V1,
    schema: PaymentConfirmationRequestedPayloadSchema,
    call: (n, b, p) =>
      n.handleConfirmationRequested({
        ...b,
        payload: {
          paymentId: p.paymentId,
          accountId: p.accountId,
          amountMinor: p.amountMinor,
          paymentDate: p.paymentDate,
        },
      }),
  },
  {
    type: PAYMENT_REVERSAL_REQUESTED_V1,
    schema: PaymentReversalRequestedPayloadSchema,
    call: (n, b, p) =>
      n.handleReversalRequested({
        ...b,
        payload: { paymentId: p.paymentId, requestId: p.requestId, accountId: p.accountId, amountMinor: p.amountMinor },
      }),
  },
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
    const parsed = parseEventPayloadLeniently(this.route.schema, event.payload);
    if (!parsed.success) throw new Error(`malformed ${this.eventType} payload for event ${event.id}`);
    if (event.propertyId === null) throw new Error(`a ${this.eventType} event must name its property`);
    await this.route.call(
      this.notifier,
      { eventId: event.id, tenantId: event.tenantId, propertyId: event.propertyId },
      parsed.data as Fields,
    );
  }
}

export function receivablesCatalogueHandlers(notifier: ReceivablesCatalogueNotifier): EventHandler[] {
  return ROUTES.map((r) => new ReceivablesCatalogueHandler(r, notifier));
}
