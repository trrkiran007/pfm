/**
 * OQ-356 (BKG-01, BR-BKG-06): one read started by a React effect, its answer applied to the screen. Returns the effect's
 * cleanup. The booking screens read availability this way; the answer is applied whenever it arrives.
 */
export function applyLatest<T, E>(
  read: () => Promise<{ data?: T; error?: E }>,
  onData: (data: T) => void,
  onError: (error: E | undefined) => void,
): () => void {
  void read().then(({ data, error }) => (data ? onData(data) : onError(error)));
  return () => undefined;
}
