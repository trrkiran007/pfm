import { RENDER_WAIT_POLL_MS, RENDER_WAIT_POLLS, RenderInProgressError } from '@propsquare/application-receivables';

/**
 * I4 slice 7 fix 2 (F5 rework): another delivery holds the render lease of the document. The delivery waits in short steps
 * (no transaction is held across the wait) and asks again, for at most RENDER_WAIT_POLLS. When the bound is spent the
 * delivery throws, and the queue retries it with its own backoff (no event is acknowledged unrendered).
 */
export async function untilNotInProgress<T extends string>(
  subjectId: string,
  attempt: () => Promise<T>,
  inProgress: T,
): Promise<T> {
  for (let poll = 0; ; poll += 1) {
    const outcome = await attempt();
    if (outcome !== inProgress) return outcome;
    if (poll >= RENDER_WAIT_POLLS) throw new RenderInProgressError(subjectId);
    await new Promise<void>((resolve) => setTimeout(resolve, RENDER_WAIT_POLL_MS));
  }
}
