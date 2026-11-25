/**
 * m-a: a call that throws has no answer (a network failure, the fetch rejects). Its result is null, so the screen clears its
 * busy flag and shows the error the way it shows a refused answer; the rejection is never left unhandled.
 */
export async function answerOrNull<T>(call: () => Promise<T>): Promise<T | null> {
  try {
    return await call();
  } catch {
    return null;
  }
}

/**
 * R6: the error a single read shows when it has no data: no answer at all (null, the call threw) is the network error; an
 * answer without data is its own error. Null when the read has data.
 */
export function readErrorOf(result: { data?: unknown; error?: unknown; response?: unknown } | null): unknown | null {
  if (result === null) return { error: { code: 'NETWORK' } };
  if (result.data !== undefined) return null;
  return result.error ?? { error: { code: 'NETWORK' } };
}
