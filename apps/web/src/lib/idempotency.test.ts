import { describe, expect, it } from 'vitest';
import { attemptsById, createAttempt, isValidIdempotencyKey, sendKeyed, settleAnswer } from './idempotency';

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

/** BIL-08: which answers end an attempt. A definitive answer (2xx, or a 4xx other than 409 in progress and 429) drops
 * the key; no answer, any 5xx, 409 IDEMPOTENCY_IN_PROGRESS and 429 keep it, so the retry replays the first answer. */
describe('BIL-08 billing writes keep the Idempotency-Key until a definitive answer', () => {
  const answer = (status: number, code?: string) => ({
    response: new Response(null, { status }),
    error: code === undefined ? undefined : { error: { code, message: 'x', details: [] } },
    data: status < 300 ? { ok: true } : undefined,
  });
  const networkFailure = () => Promise.reject(new TypeError('Failed to fetch'));
  const ok = () => Promise.resolve(answer(201));

  /** One submit per body; each send takes the next scripted outcome (201 once the script runs out). */
  async function run(script: Array<() => Promise<unknown>>, bodies: unknown[]) {
    let n = 0;
    const seen: string[] = [];
    const gen = () => `bil08-key-${(n += 1).toString().padStart(4, '0')}-abcd`;
    const attempt = createAttempt(gen);
    const send = (key: string) => {
      seen.push(key);
      const next = script.shift() ?? ok;
      return next() as Promise<{ response: Response; error?: unknown }>;
    };
    const results: unknown[] = [];
    for (const body of bodies) results.push(await sendKeyed(attempt, send, body));
    return { seen, results };
  }

  it('BIL-08: network failure, then 409 IDEMPOTENCY_IN_PROGRESS, then the third send reuses the same key', async () => {
    const { seen, results } = await run(
      [networkFailure, () => Promise.resolve(answer(409, 'IDEMPOTENCY_IN_PROGRESS')), ok],
      [{ a: 1 }, { a: 1 }, { a: 1 }, { a: 1 }],
    );
    expect(results[0]).toBeNull();
    expect(seen[1]).toBe(seen[0]);
    expect(seen[2]).toBe(seen[0]);
    expect(seen[3]).not.toBe(seen[0]);
  });

  it('m-c: the same payload sent to another property or resource is a new attempt (the fingerprint names the path)', async () => {
    let n = 0;
    const attempt = createAttempt(() => `m-c-key-${(n += 1).toString().padStart(4, '0')}-abcd`);
    const seen: string[] = [];
    // No answer keeps the attempt open, so the next send is the same attempt unless its path differs.
    const send = (key: string) => {
      seen.push(key);
      return Promise.reject(new TypeError('Failed to fetch'));
    };
    await sendKeyed(attempt, send, { version: 3 }, 'prop-1/run-1');
    await sendKeyed(attempt, send, { version: 3 }, 'prop-2/run-1');
    await sendKeyed(attempt, send, { version: 3 }, 'prop-2/run-2');
    expect(seen[1]).not.toBe(seen[0]);
    expect(seen[2]).not.toBe(seen[1]);
  });

  it('BIL-08: 429 RATE_LIMITED keeps the key', async () => {
    const { seen } = await run([() => Promise.resolve(answer(429, 'RATE_LIMITED')), ok], [{ a: 1 }, { a: 1 }]);
    expect(seen[1]).toBe(seen[0]);
  });

  it('BIL-08: 5xx keeps the key', async () => {
    const { seen } = await run([() => Promise.resolve(answer(503)), ok], [{ a: 1 }, { a: 1 }]);
    expect(seen[1]).toBe(seen[0]);
  });

  it('BIL-08: 422 drops the key, so the next submit is a new attempt', async () => {
    const { seen, results } = await run(
      [() => Promise.resolve(answer(422, 'AMOUNT_OUT_OF_RANGE')), ok],
      [{ a: 1 }, { a: 1 }],
    );
    expect(results[0]).toEqual(answer(422, 'AMOUNT_OUT_OF_RANGE'));
    expect(seen[1]).not.toBe(seen[0]);
  });

  it('BIL-08: a 2xx answer drops the key', async () => {
    const { seen } = await run([ok], [{ a: 1 }, { a: 1 }]);
    expect(seen[1]).not.toBe(seen[0]);
  });

  it('BIL-08: an edited payload gets a new key even after a retryable failure', async () => {
    const { seen } = await run([networkFailure], [{ a: 1 }, { a: 2 }]);
    expect(seen[1]).not.toBe(seen[0]);
  });

  it('BIL-08: the same payload after a network failure keeps the key', async () => {
    const { seen } = await run([networkFailure], [{ a: 1 }, { a: 1 }]);
    expect(seen[1]).toBe(seen[0]);
  });
});

describe('BKG-01 booking writes keep the Idempotency-Key until a definitive answer (same rule as BIL-08)', () => {
  const answer = (status: number, code?: string) => ({
    response: new Response(null, { status }),
    ...(code ? { error: { error: { code, message: '', details: [], requestId: 'r' } } } : {}),
  });

  it('BKG-01: 409 IDEMPOTENCY_IN_PROGRESS keeps the key for the next send', () => {
    const attempt = createAttempt();
    const first = attempt.key();
    settleAnswer(attempt, answer(409, 'IDEMPOTENCY_IN_PROGRESS'));
    expect(attempt.key()).toBe(first);
  });

  it('BKG-01: 429 and 5xx keep the key', () => {
    const attempt = createAttempt();
    const first = attempt.key();
    settleAnswer(attempt, answer(429, 'RATE_LIMITED'));
    settleAnswer(attempt, answer(503));
    expect(attempt.key()).toBe(first);
  });

  it('BKG-01: 409 BOOKING_SLOT_TAKEN and 2xx end the attempt', () => {
    const attempt = createAttempt();
    const first = attempt.key();
    settleAnswer(attempt, answer(409, 'BOOKING_SLOT_TAKEN'));
    const second = attempt.key();
    expect(second).not.toBe(first);
    settleAnswer(attempt, answer(201));
    expect(attempt.key()).not.toBe(second);
  });
});

/** m-b: a screen that writes for many rows (one booking per row) keeps one attempt per row, never one shared attempt. */
describe('m-b one Idempotency-Key attempt per booking', () => {
  it('m-b: two bookings get two keys, and the same booking gets its own attempt back', () => {
    let n = 0;
    const attemptOf = attemptsById(() => `m-b-key-${(n += 1).toString().padStart(4, '0')}-abcd`);
    const first = attemptOf('0195f3a0-0000-7000-8000-0000000000d1');
    const second = attemptOf('0195f3a0-0000-7000-8000-0000000000d2');
    expect(second.key()).not.toBe(first.key());
    expect(attemptOf('0195f3a0-0000-7000-8000-0000000000d1')).toBe(first);
  });
});
