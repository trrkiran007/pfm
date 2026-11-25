import { STATEMENT_RENDERER_CONSUMER, type StatementExportService } from '@propsquare/application-receivables';
import { STATEMENT_REQUESTED_V1, StatementRequestedPayloadSchema, type EventEnvelope } from '@propsquare/contracts';
import type { EventHandler } from '../dispatcher';
import { untilNotInProgress } from './render-wait';
import { DEFAULT_EVENT_ATTEMPTS } from '../bookings/notification-attempts';

export { STATEMENT_RENDERER_CONSUMER };

/**
 * BIL-13: the renderer of receivables.statement.requested.v1. Its own retry budget (ADR-0006 default), apart from the invoice
 * renderer's. The payload is refused unless it is exactly the contract (ids and dates; a name or a number is refused). The log
 * line carries ids, the outcome and the render time only (CLAUDE.md section 10).
 */
export class StatementRenderHandler implements EventHandler {
  readonly consumer = STATEMENT_RENDERER_CONSUMER;
  readonly eventType = STATEMENT_REQUESTED_V1;
  readonly attempts = DEFAULT_EVENT_ATTEMPTS;

  constructor(
    private readonly deps: {
      readonly service: Pick<StatementExportService, 'renderRequested'>;
      readonly log: (line: Record<string, unknown>) => void;
    },
  ) {}

  async handle(event: EventEnvelope): Promise<void> {
    const parsed = StatementRequestedPayloadSchema.safeParse(event.payload);
    if (!parsed.success) throw new Error(`malformed ${STATEMENT_REQUESTED_V1} payload for event ${event.id}`);
    if (event.propertyId === null) throw new Error('a statement event must name its property');
    const started = performance.now();
    const outcome = await untilNotInProgress(
      parsed.data.statementExportId,
      () =>
        this.deps.service.renderRequested({
          tenantId: event.tenantId,
          propertyId: event.propertyId as string,
          exportId: parsed.data.statementExportId,
          eventId: event.id,
        }),
      'in_progress',
    );
    this.deps.log({
      msg: 'statement pdf',
      tenantId: event.tenantId,
      propertyId: event.propertyId,
      statementExportId: parsed.data.statementExportId,
      eventId: event.id,
      outcome,
      renderMs: Math.round(performance.now() - started),
    });
  }
}
