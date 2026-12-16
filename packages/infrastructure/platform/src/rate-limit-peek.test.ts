import { describe, expect, it } from 'vitest';
import { InMemoryRateLimiter } from './rate-limit';

/** I7 slice 4 fix (R28 M4, NFR-07): a look at a key's count that does not add to it (the webhook's source limit before any fetch). */
describe('R28 M4 InMemoryRateLimiter.peek', () => {
  it('NFR-07: peek answers whether one more hit is allowed and never counts itself', async () => {
    const l = new InMemoryRateLimiter();
    expect(await l.peek('src', 2, 60)).toEqual({ allowed: true });
    await l.hit('src', 2, 60);
    expect(await l.peek('src', 2, 60)).toEqual({ allowed: true });
    await l.hit('src', 2, 60);
    for (let i = 0; i < 3; i++) expect(await l.peek('src', 2, 60)).toEqual({ allowed: false });
    expect((await l.hit('src', 2, 60)).remaining).toBe(0);
    expect(l.size).toBe(1);
  });
});
