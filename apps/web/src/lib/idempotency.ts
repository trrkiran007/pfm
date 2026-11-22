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
  /** The key of the current attempt (created on first use, reused until the attempt settles). */
  key(): string;
  /** `final`: the server answered (success or a business error). `retryable`: no answer; keep the key. */
  settle(outcome: 'final' | 'retryable'): void;
}

export function createAttempt(generate: () => string = newIdempotencyKey): Attempt {
  let current: string | null = null;
  return {
    key() {
      current ??= generate();
      return current;
    },
    settle(outcome) {
      if (outcome === 'final') current = null;
    },
  };
}
