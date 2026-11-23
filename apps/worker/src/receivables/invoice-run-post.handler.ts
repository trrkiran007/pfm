import type { InvoiceRunPoster, PostOutcome } from '@propsquare/application-receivables';
import { RUN_POST_REQUESTED_V1, RunPostRequestedPayloadSchema, type EventEnvelope } from '@propsquare/contracts';
import type { EventHandler } from '../dispatcher';

/** The consumer name the run poster records in the receivables inbox (ADR-0006, the same name the application uses). */
export const INVOICE_RUN_POSTER_CONSUMER = 'receivables.invoice-run-poster';

/**
 * BIL-05: consumes a run's post request. One delivery posts the run's ready batches through the application's poster, one
 * transaction per batch, and a duplicate or a resumed delivery posts only what is still ready (ADR-0006). The event names
 * its tenant and property; the poster opens every transaction with that RLS context and refuses a run of another property.
 * A run that cannot post is recorded as failed by the poster and is not retried here: resuming it is the user's request.
 */
export class InvoiceRunPostHandler implements EventHandler {
  readonly consumer = INVOICE_RUN_POSTER_CONSUMER;
  readonly eventType = RUN_POST_REQUESTED_V1;

  constructor(private readonly poster: Pick<InvoiceRunPoster, 'postRequested'>) {}

  async handle(event: EventEnvelope): Promise<void> {
    const payload = RunPostRequestedPayloadSchema.parse(event.payload);
    if (event.propertyId === null) throw new Error('a run post request must name its property');
    const outcome: PostOutcome = await this.poster.postRequested({
      tenantId: event.tenantId,
      propertyId: event.propertyId,
      runId: payload.runId,
      eventId: event.id,
      requestedBy: payload.requestedBy,
      requestId: event.traceparent ?? event.id,
    });
    // Only an unrecoverable infrastructure error is thrown (BullMQ retries it); the poster has already recorded a failed run.
    void outcome;
  }
}
