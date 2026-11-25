import { describe, expect, it } from 'vitest';
import { answerOrNull, readErrorOf, settled } from './no-answer';

/** m-a: a call that throws (no answer from the server) is no answer, so the screen clears its busy flag and shows the error. */
describe('m-a a run action with no answer', () => {
  it('m-a: a discard whose request throws resolves to null, it does not reject', async () => {
    const result = await answerOrNull(() => Promise.reject(new TypeError('Failed to fetch')));
    expect(result).toBeNull();
  });

  it('m-a: an answer passes through unchanged', async () => {
    const answer = { data: { id: 'run-1' }, response: new Response(null, { status: 200 }) };
    expect(await answerOrNull(() => Promise.resolve(answer))).toBe(answer);
  });
});

/** R6: a read that gets no data (refused, or no answer at all) is an error state for the screen, never a silent empty list. */
describe('R6 a single read with no data is an error', () => {
  it('R6: a thrown read gives the network error; an answer without data gives its own error', async () => {
    const thrown = await answerOrNull(() => Promise.reject(new TypeError('Failed to fetch')));
    expect(readErrorOf(thrown)).toEqual({ error: { code: 'NETWORK' } });
    const refused = { error: { error: { code: 'FORBIDDEN' } }, response: new Response(null, { status: 403 }) };
    expect(readErrorOf(refused)).toEqual({ error: { code: 'FORBIDDEN' } });
    expect(readErrorOf({ data: { items: [] }, response: new Response(null, { status: 200 }) })).toBeNull();
  });
});

/** m1: a write or read the screen awaits settles to a value or to the error it shows, and never rejects the screen. */
describe('m1 a settled call gives the value or the error, never a rejection', () => {
  it('m1: a thrown save is the network error; a refused save is its own error; a saved answer is the value', async () => {
    const thrown = await settled(() => Promise.reject(new TypeError('Failed to fetch')));
    expect(thrown).toEqual({ ok: false, error: { error: { code: 'NETWORK' } } });
    const refused = { error: { error: { code: 'VERSION_CONFLICT' } }, response: new Response(null, { status: 409 }) };
    expect(await settled(() => Promise.resolve(refused))).toEqual({
      ok: false,
      error: { error: { code: 'VERSION_CONFLICT' } },
    });
    const saved = { data: { version: 2 }, response: new Response(null, { status: 200 }) };
    expect(await settled(() => Promise.resolve(saved))).toEqual({ ok: true, value: saved });
  });
});
