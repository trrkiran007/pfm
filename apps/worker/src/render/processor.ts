// I5 slice 0 (BIL-07, BIL-13, ADR-0006, NFR-13): the processor of the render queue. One job renders one document of one tenant.
// The job names ids and a kind; the processor opens nothing itself: the receivables services open their own transactions with the
// RLS context of the job's tenant and property before any query, and no transaction is held while a document is rendered.
import { RENDER_QUEUE, RenderRequestSchema, type RenderRequest } from '@propsquare/contracts';
import type {
  InvoiceDocumentService,
  ReceiptDocumentService,
  StatementExportService,
} from '@propsquare/application-receivables';
import { recordDeadLetter, type AlertSink, type Pool } from '@propsquare/platform';
import type { IdGenerator } from '@propsquare/shared-kernel';
import { DelayedError, UnrecoverableError } from 'bullmq';

/** A render waits this long before it asks again while another job holds the render lease of its document (not an attempt). */
export const RENDER_BUSY_DELAY_MS = 5_000;

/** The reason of a malformed render job: fixed text, so no payload content reaches the failure record (I5 slice 0 fix F4-F5). */
export const MALFORMED_RENDER_PAYLOAD = 'render payload is malformed (not retried)';

/** The part of a BullMQ job the processor uses. */
export interface RenderJobLike {
  readonly data: unknown;
  moveToDelayed(timestamp: number, token?: string): Promise<void>;
}

export interface RenderProcessorDeps {
  readonly invoices: Pick<InvoiceDocumentService, 'renderPosted' | 'renderCancelled'>;
  readonly statements?: Pick<StatementExportService, 'renderRequested'>;
  /**
   * I5 slice 6 (RCT-01, RCT-06): the receipt renderer (renders the receipt's current state). I5 slice 9 fix (R5): its
   * `renderReprint` renders a `receipt_copy` job (a duplicate copy).
   */
  readonly receipts?: Pick<ReceiptDocumentService, 'renderIssued' | 'renderCancelled'> &
    Partial<Pick<ReceiptDocumentService, 'renderReprint'>>;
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
  // I5 slice 9 fix (R5): at most one copy in flight in this worker; a second copy waits (delayed, no attempt spent). First renders
  // never wait for a copy (their priority also takes them first from the queue).
  let copyInFlight = false;
  const delay = async (job: RenderJobLike, token: string | undefined): Promise<never> => {
    await job.moveToDelayed(Date.now() + (deps.busyDelayMs ?? RENDER_BUSY_DELAY_MS), token);
    throw new DelayedError();
  };
  return async (job, token) => {
    // I5 slice 0 fix F4: a payload that does not parse can never render; it is unrecoverable, so the queue does not retry it.
    const parsed = RenderRequestSchema.safeParse(job.data);
    if (!parsed.success) {
      deps.log({ msg: 'render job payload malformed', outcome: 'malformed', payloadBytes: payloadBytes(job.data) });
      throw new UnrecoverableError(MALFORMED_RENDER_PAYLOAD);
    }
    const request = parsed.data as RenderRequest;
    const copy = request.kind === 'receipt_copy';
    if (copy && copyInFlight) return delay(job, token);
    if (copy) copyInFlight = true;
    const started = performance.now();
    let outcome: string;
    try {
      outcome = await renderOnce(deps, request);
    } finally {
      if (copy) copyInFlight = false;
    }
    if (outcome === 'in_progress') return delay(job, token);
    deps.log({
      msg: outcome === 'not_found' ? 'render job subject not found' : 'render job',
      kind: request.kind,
      tenantId: request.tenantId,
      propertyId: request.propertyId,
      ...subjectOf(request),
      eventId: request.eventId,
      // I5 slice 0 fix F7: the trace id only (the 32-hex trace of the traceparent), never the traceparent string.
      ...(request.traceparent ? { traceId: request.traceparent.slice(3, 35) } : {}),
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
    case 'receipt_issued':
    case 'receipt_cancelled': {
      if (!deps.receipts) throw new Error('no receipt renderer is bound in this composition (RCT-01)');
      const input = { ...scope, receiptId: r.subjectId };
      return r.kind === 'receipt_issued' ? deps.receipts.renderIssued(input) : deps.receipts.renderCancelled(input);
    }
    case 'receipt_copy':
      // C9: copies queued before rct.duplicate_reprint was turned off are drained (the renderer reads no flag).
      if (!deps.receipts?.renderReprint)
        throw new Error('no receipt copy renderer is bound in this composition (RCT-07)');
      return deps.receipts.renderReprint({ ...scope, reprintId: r.subjectId });
  }
}

/** The id field of the log line for the job's subject (CLAUDE.md section 10: ids only). */
function subjectOf(r: RenderRequest): Record<string, string> {
  if (r.kind === 'statement') return { statementExportId: r.subjectId };
  if (r.kind === 'receipt_issued' || r.kind === 'receipt_cancelled') return { receiptId: r.subjectId };
  if (r.kind === 'receipt_copy') return { reprintId: r.subjectId };
  return { invoiceId: r.subjectId };
}

/**
 * The 'failed' hook of the render worker. BullMQ emits 'failed' both for a job it will retry and for one that has ended failed, so
 * the hook asks BullMQ for the state and dead-letters only a job in the failed set (I5 slice 0 fix F3, BR-COM-04, NFR-13): once, with
 * one alert. The dead letter keeps the known id fields only, or a fixed marker and the byte length of a payload that does not parse
 * (fix F5, CLAUDE.md section 10): no payload content is stored, logged or alerted.
 */
export function renderDeadLetterOnFailed(deps: {
  readonly systemPool: Pool;
  readonly ids: IdGenerator;
  readonly alerts: AlertSink;
}): (job: RenderFailedJob | undefined, error: Error) => void {
  return (job, error) => {
    if (!job) return;
    void deadLetterIfEndedFailed(deps, job, error).catch((e: unknown) =>
      deps.alerts.alert('dead_letter_state_unknown', {
        queue: RENDER_QUEUE,
        jobId: String(job.id),
        error: e instanceof Error ? e.message : String(e),
      }),
    );
  };
}

async function deadLetterIfEndedFailed(
  deps: { readonly systemPool: Pool; readonly ids: IdGenerator; readonly alerts: AlertSink },
  job: RenderFailedJob,
  error: Error,
): Promise<void> {
  if ((await job.getState()) !== 'failed') return;
  const letter = deadLetterOf(job.data);
  await recordDeadLetter(
    deps.systemPool,
    {
      queue: RENDER_QUEUE,
      jobId: String(job.id),
      jobName: job.name,
      tenantId: letter.tenantId,
      payload: letter.payload,
      error: error.message,
      attempts: job.attemptsMade,
    },
    { ids: deps.ids, alerts: deps.alerts },
  );
}

/** The dead-letter view of a job's data: its known ids when it parses, otherwise a marker and the size (never the content). */
function deadLetterOf(data: unknown): { tenantId: string | null; payload: unknown } {
  const parsed = RenderRequestSchema.safeParse(data);
  if (parsed.success) {
    const r = parsed.data;
    return {
      tenantId: r.tenantId,
      payload: {
        kind: r.kind,
        tenantId: r.tenantId,
        propertyId: r.propertyId,
        subjectId: r.subjectId,
        eventId: r.eventId,
      },
    };
  }
  return { tenantId: null, payload: { malformed: true, bytes: payloadBytes(data) } };
}

/** The size of a job's data as JSON, in bytes (0 when it cannot be serialised). */
function payloadBytes(data: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(data) ?? 'null', 'utf8');
  } catch {
    return 0;
  }
}

/** The job fields the dead-letter hook reads (a BullMQ Job satisfies it). */
export interface RenderFailedJob {
  readonly id?: string;
  readonly name: string;
  readonly data: unknown;
  readonly attemptsMade: number;
  /** BullMQ's state of the job: 'failed' only when no further attempt will run (I5 slice 0 fix F3). */
  getState(): Promise<string>;
}
