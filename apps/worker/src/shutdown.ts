/** Anything the worker stops on shutdown. */
export interface Stoppable {
  close(): Promise<unknown>;
}

/**
 * m2 (BIL-07, ADR-0003): the consumers finish or give up first, and only then does the headless browser close, so no render is
 * cut in the middle. A render attempted after the browser closed is refused by the renderer itself.
 */
export async function stopDocumentWorkers(parts: {
  readonly worker: Stoppable;
  /** I5 slice 0: the render queue's worker and queue (BIL-07), closed with the other consumers. */
  readonly renderWorker?: Stoppable;
  readonly renderQueue?: Stoppable;
  readonly publisher: Stoppable;
  readonly documents: Stoppable;
}): Promise<void> {
  await Promise.allSettled([
    parts.worker.close(),
    parts.renderWorker?.close() ?? Promise.resolve(),
    parts.renderQueue?.close() ?? Promise.resolve(),
    parts.publisher.close(),
  ]);
  await parts.documents.close().catch(() => undefined);
}
