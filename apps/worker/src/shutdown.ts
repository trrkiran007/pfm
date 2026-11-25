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
  readonly publisher: Stoppable;
  readonly documents: Stoppable;
}): Promise<void> {
  await Promise.allSettled([parts.worker.close(), parts.publisher.close()]);
  await parts.documents.close().catch(() => undefined);
}
