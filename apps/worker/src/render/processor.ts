// I5 slice 0 (BIL-07, BIL-13, ADR-0006, NFR-13): the processor of the render queue. One job renders one document of one tenant.
// The job names ids and a kind; the processor opens nothing itself: the receivables services open their own transactions with the
// RLS context of the job's tenant and property before any query, and no transaction is held while a document is rendered.
import { RENDER_QUEUE, RenderRequestSchema, type RenderRequest } from '@propsquare/contracts';
import type { InvoiceDocumentService, StatementExportService } from '@propsquare/application-receivables';
import { recordDeadLetter, type AlertSink, type Pool } from '@propsquare/platform';
import type { IdGenerator } from '@propsquare/shared-kernel';
import { DelayedError } from 'bullmq';

/** A render waits this long before it asks again while another job holds the render lease of its document (not an attempt). */
export const RENDER_BUSY_DELAY_MS = 5_000;

/** The part of a BullMQ job the processor uses. */
export interface RenderJobLike {
  readonly data: unknown;
  moveToDelayed(timestamp: number, token?: string): Promise<void>;
}

export interface RenderProcessorDeps {
  readonly invoices: Pick<InvoiceDocumentService, 'renderPosted' | 'renderCancelled'>;
  readonly statements?: Pick<StatementExportService, 'renderRequested'>;
  /** Ids, kind, outcome and the render time only (CLAUDE.md section 10). */
  readonly log: (line: Record<string, unknown>) => void;
  readonly busyDelayMs?: number;
}

/**
 * Renders the document of one job. A document another job is rendering is not an error: the job is delayed (no attempt is
 * spent) and asks again, so the queue never fails a job for a lease. A subject the tenant cannot see renders nothing and is
 * logged. A render that throws is retried by the queue with its backoff, and dead-lettered when the budget is spent.
 */
export function renderProcessor(deps: RenderProcessorDeps): (job: RenderJobLike, token?: string) => Promise<void> {
  return async (job, token) => {
    const request = RenderRequestSchema.parse(job.data) as RenderRequest;
    const started = performance.now();
    const outcome = await renderOnce(deps, request);
    if (outcome === 'in_progress') {
      await job.moveToDelayed(Date.now() + (deps.busyDelayMs ?? RENDER_BUSY_DELAY_MS), token);
      throw new DelayedError();
    }
    deps.log({
      msg: outcome === 'not_found' ? 'render job subject not found' : 'render job',
      kind: request.kind,
      tenantId: request.tenantId,
      propertyId: request.propertyId,
      ...(request.kind === 'statement' ? { statementExportId: request.subjectId } : { invoiceId: request.subjectId }),
      eventId: request.eventId,
      outcome,
      renderMs: Math.round(performance.now() - started),
    });
  };
}

async function renderOnce(deps: RenderProcessorDeps, r: RenderRequest): Promise<string> {
  const scope = { tenantId: r.tenantId, propertyId: r.propertyId, eventId: r.eventId };
  switch (r.kind) {
    case 'invoice_posted':
      return deps.invoices.renderPosted({ ...scope, invoiceId: r.subjectId });
    case 'invoice_cancelled':
      return deps.invoices.renderCancelled({ ...scope, invoiceId: r.subjectId });
    case 'statement':
      if (!deps.statements) throw new Error('no statement renderer is bound in this composition (BIL-13)');
      return deps.statements.renderRequested({ ...scope, exportId: r.subjectId });
  }
}

/**
 * The 'failed' hook of the render worker: a job whose attempts are spent is dead-lettered once (queue, job id) and alerted
 * (BR-COM-04, NFR-13, ADR-0006). The payload is the job's ids only.
 */
export function renderDeadLetterOnFailed(deps: {
  readonly systemPool: Pool;
  readonly ids: IdGenerator;
  readonly alerts: AlertSink;
}): (job: RenderFailedJob | undefined, error: Error) => void {
  return (job, error) => {
    if (!job || job.attemptsMade < (job.opts.attempts ?? 1)) return;
    const tenantId =
      typeof (job.data as { tenantId?: unknown } | null)?.tenantId === 'string'
        ? (job.data as { tenantId: string }).tenantId
        : null;
    void recordDeadLetter(
      deps.systemPool,
      {
        queue: RENDER_QUEUE,
        jobId: String(job.id),
        jobName: job.name,
        tenantId,
        payload: job.data,
        error: error.message,
        attempts: job.attemptsMade,
      },
      { ids: deps.ids, alerts: deps.alerts },
    );
  };
}

/** The job fields the dead-letter hook reads (a BullMQ Job satisfies it). */
export interface RenderFailedJob {
  readonly id?: string;
  readonly name: string;
  readonly data: unknown;
  readonly attemptsMade: number;
  readonly opts: { readonly attempts?: number };
}
