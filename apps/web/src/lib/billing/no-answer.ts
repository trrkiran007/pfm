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
