import { describe, expect, it } from 'vitest';
import { createAttempt, isValidIdempotencyKey } from './idempotency';

/** ADR-0007: one Idempotency-Key per submit attempt; a retry of the same attempt reuses it. */
describe('ADR-0007 idempotency key per submit attempt', () => {
  let n = 0;
  const gen = () => `key-${(n += 1).toString().padStart(4, '0')}-abcdefgh`;

  it('ADR-0007: a retry of an unsettled attempt reuses the same key', () => {
    const attempt = createAttempt(gen);
    const first = attempt.key();
    expect(attempt.key()).toBe(first);
  });

  it('ADR-0007: a settled attempt (definitive answer) gives the next submit a fresh key', () => {
    const attempt = createAttempt(gen);
    const first = attempt.key();
    attempt.settle('final');
    expect(attempt.key()).not.toBe(first);
  });

  it('ADR-0007: a network failure keeps the key, so the retry is the same attempt', () => {
    const attempt = createAttempt(gen);
    const first = attempt.key();
    attempt.settle('retryable');
    expect(attempt.key()).toBe(first);
  });

  it('ADR-0007: generated keys satisfy the API rule (16 to 128 safe characters)', () => {
    expect(isValidIdempotencyKey(createAttempt().key())).toBe(true);
    expect(isValidIdempotencyKey('short')).toBe(false);
    expect(isValidIdempotencyKey('has space in it 12345')).toBe(false);
  });
});
