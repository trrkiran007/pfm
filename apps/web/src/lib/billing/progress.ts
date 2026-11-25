/**
 * Polling decisions for the run and the statement export screens. Pure: the screen owns the timer and asks what to do
 * next after each answer. The server decides every state; these only say whether to ask again.
 */

export interface RunSnapshot {
  state: string;
  version: number;
  counts: { items: number; ready: number; posted: number; skipped: number; exception: number };
}

export interface PollStep {
  poll: boolean;
  unchanged: number;
}

/** Consecutive polls with no change after which a posting run stops being polled (the screen then offers a refresh). */
export const UNCHANGED_POLLS_LIMIT = 3;

/**
 * m8: a posting run is polled every two seconds and is reported as stalled only after this many polls with no change
 * (sixty seconds). The screen keeps polling a busy run that the server is still answering for, up to this bound.
 */
export const STALL_AFTER_UNCHANGED_POLLS = 30;

/** m8: a run is stalled only while it is posting and has not moved for the whole bound. */
export function runStalled(state: string, unchanged: number, limit: number = STALL_AFTER_UNCHANGED_POLLS): boolean {
  return state === 'posting' && unchanged >= limit;
}

function same(a: RunSnapshot, b: RunSnapshot): boolean {
  return (
    a.state === b.state &&
    a.version === b.version &&
    a.counts.ready === b.counts.ready &&
    a.counts.posted === b.counts.posted &&
    a.counts.skipped === b.counts.skipped &&
    a.counts.exception === b.counts.exception
  );
}

/**
 * BIL-05: keep polling a run only while it is posting and its counts still move. A run that leaves `posting` stops
 * polling at once; a posting run that has not moved for the limit stops too, and the screen says so.
 */
export function pollStep(
  previous: RunSnapshot | null,
  next: RunSnapshot,
  unchanged: number,
  limit: number = UNCHANGED_POLLS_LIMIT,
): PollStep {
  if (next.state !== 'posting') return { poll: false, unchanged: 0 };
  const stillSame = previous !== null && same(previous, next);
  const count = stillSame ? unchanged + 1 : 0;
  return { poll: count < limit, unchanged: count };
}

export interface ProgressCounts {
  total: number;
  processed: number;
  remaining: number;
  posted: number;
  exception: number;
  skipped: number;
}

/** BIL-05 progress: what has been handled (posted, skipped or an exception) and what is still ready. */
export function progressCounts(counts: RunSnapshot['counts']): ProgressCounts {
  const processed = counts.posted + counts.skipped + counts.exception;
  return {
    total: counts.items,
    processed,
    remaining: counts.ready,
    posted: counts.posted,
    exception: counts.exception,
    skipped: counts.skipped,
  };
}

export const EXPORT_POLL_LIMIT = 30;

/** m-g: a statement export is polled while it is not rendered and the attempt limit is not reached. */
export function exportPollDue(state: string, attempts: number, limit: number = EXPORT_POLL_LIMIT): boolean {
  return state !== 'rendered' && attempts < limit;
}

/** Failed polls of a posting run that are retried before the screen reports the error (m-f). */
export const POLL_FAILURE_LIMIT = 3;

/**
 * m-f: a poll that got no answer, or a refused one, is retried while `failures` (the earlier ones) is below the limit. The
 * screen reports the error once this says stop; it never ends the polling without a message.
 */
export function pollAfterFailure(
  failures: number,
  limit: number = POLL_FAILURE_LIMIT,
): { poll: boolean; failures: number } {
  return { poll: failures < limit, failures: failures + 1 };
}

/** BIL-13: a statement export is polled until it is rendered, or until the attempt limit. */
export function exportPollStep(state: string, attempts: number, limit: number = EXPORT_POLL_LIMIT): { poll: boolean } {
  if (state === 'rendered') return { poll: false };
  return { poll: attempts < limit };
}

/**
 * m2: a statement export poll that got no data, or was rejected, is retried while the failures so far are under the bound
 * (the same bound as a run poll); then the screen shows its error and stops, never silently.
 */
export function exportPollRetry(failures: number): { retry: boolean; failures: number } {
  const step = pollAfterFailure(failures);
  return { retry: step.poll, failures: step.failures };
}
