/**
 * OQ-356 (BKG-01, BR-BKG-06): one read started by a React effect, its answer applied to the screen only while the read is
 * still current. Returns the effect's cleanup: once a dependency changes (another day, another amenity), the earlier read's
 * answer or error is ignored, whenever it lands (the `cancelled` pattern of the calendar and amenity screens).
 */
export function applyLatest<T, E>(
  read: () => Promise<{ data?: T; error?: E }>,
  onData: (data: T) => void,
  onError: (error: E | undefined) => void,
): () => void {
  let cancelled = false;
  void read().then(({ data, error }) => {
    if (cancelled) return;
    if (data) onData(data);
    else onError(error);
  });
  return () => {
    cancelled = true;
  };
}
