import { describe, expect, it } from 'vitest';
import { answerOrNull, readErrorOf } from './no-answer';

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
