import { errorCodeOf } from './errors';

/**
 * ADR-0007: every write that creates money or bookings sends an Idempotency-Key. One key belongs to one submit
 * attempt: a retry after a network failure reuses it (the server replays the first answer), and a definitive
 * answer ends the attempt so the next submit is a new one.
 */
export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.-]{16,128}$/;

export function isValidIdempotencyKey(key: string): boolean {
  return IDEMPOTENCY_KEY_RE.test(key);
}

/** A random UUID (v4 layout) from Web Crypto; `randomUUID` needs a secure context, so fall back to random bytes. */
export function newIdempotencyKey(): string {
  const c = globalThis.crypto;
  if (typeof c.randomUUID === 'function') return c.randomUUID();
  const b = c.getRandomValues(new Uint8Array(16));
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x40;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export interface Attempt {
  /**
   * The key of the current attempt (created on first use, reused until the attempt settles). A different
   * `fingerprint` (the payload the user submits) means the user changed the form: the key is replaced (BIL-08).
   */
  key(fingerprint?: string): string;
  /** `final`: the server answered (success or a business error). `retryable`: no answer; keep the key. */
  settle(outcome: 'final' | 'retryable'): void;
}

export function createAttempt(generate: () => string = newIdempotencyKey): Attempt {
  let current: string | null = null;
  let currentFingerprint: string | undefined;
  return {
    key(fingerprint) {
      if (current !== null && fingerprint !== currentFingerprint) current = null;
      if (current === null) {
        current = generate();
        currentFingerprint = fingerprint;
      }
      return current;
    },
    settle(outcome) {
      if (outcome === 'final') current = null;
    },
  };
}

/**
 * BIL-08: whether an answer ends the attempt. A definitive answer (2xx, or a 4xx other than 409 IDEMPOTENCY_IN_PROGRESS
 * and 429) is `final`. Any 5xx, 409 IDEMPOTENCY_IN_PROGRESS and 429 are `retryable`: the same submission must send the
 * same key so the server replays its first answer (ADR-0007).
 */
export function outcomeOfAnswer(status: number, code: string | undefined): 'final' | 'retryable' {
  if (status >= 500 || status === 429) return 'retryable';
  if (status === 409 && code === 'IDEMPOTENCY_IN_PROGRESS') return 'retryable';
  return 'final';
}

/** Settles an attempt by the answer it got (BIL-08, BKG-01): see `outcomeOfAnswer`. */
export function settleAnswer(attempt: Attempt, res: { response: Response; error?: unknown }): void {
  attempt.settle(outcomeOfAnswer(res.response.status, errorCodeOf(res.error)));
}

/**
 * m-b: a screen that writes for many rows keeps one attempt per row (a booking id), so one row's key never serves another.
 * The same id gets the same attempt back.
 */
export function attemptsById(generate: () => string = newIdempotencyKey): (id: string) => Attempt {
  const byId = new Map<string, Attempt>();
  return (id) => {
    let attempt = byId.get(id);
    if (attempt === undefined) {
      attempt = createAttempt(generate);
      byId.set(id, attempt);
    }
    return attempt;
  };
}

/**
 * Sends one keyed write (BIL-08). `payload` is what the form submits: a changed payload gets a new key. `scope` names the
 * path the write goes to (m-c: the property, and the resource where the path has one), so the same payload sent to another
 * one is a new attempt too. No answer (network failure) returns null and keeps the key; an answer settles the attempt by
 * `outcomeOfAnswer`.
 */
export async function sendKeyed<T extends { response: Response; error?: unknown }>(
  attempt: Attempt,
  send: (key: string) => Promise<T>,
  payload?: unknown,
  scope?: string,
): Promise<T | null> {
  const fingerprint =
    payload === undefined && scope === undefined ? undefined : JSON.stringify([scope ?? null, payload ?? null]);
  try {
    const res = await send(attempt.key(fingerprint));
    settleAnswer(attempt, res);
    return res;
  } catch {
    attempt.settle('retryable');
    return null;
  }
}
