import { describe, expect, it } from 'vitest';
import { answerOrNull } from './no-answer';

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
