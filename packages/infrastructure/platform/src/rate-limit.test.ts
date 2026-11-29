import { describe, expect, it } from 'vitest';
import { IN_MEMORY_RATE_LIMIT_MAX_KEYS, InMemoryRateLimiter } from './rate-limit';

/**
 * I5 slice 4 fix pass (OQ-143, NFR-07): the in-memory limiter bounds its memory by evicting its oldest buckets, never by
 * clearing every bucket, so a flood of distinct keys (forged webhook sources, say) cannot reset the count of a key under attack.
 */
describe('NFR-07 the in-memory limiter under a flood of keys', () => {
  it('NFR-07 / OQ-143: a hot key keeps its count while many other keys arrive; the map stays bounded', async () => {
    const l = new InMemoryRateLimiter();
    for (let i = 0; i < 5; i++) await l.hit('hot', 5, 60);
    for (let i = 0; i < IN_MEMORY_RATE_LIMIT_MAX_KEYS + 50; i++) {
      await l.hit(`noise-${i}`, 5, 60);
      if (i % 1000 === 0) await l.hit('hot', 5, 60);
    }
    expect((await l.hit('hot', 5, 60)).allowed).toBe(false);
    expect(l.size).toBeLessThanOrEqual(IN_MEMORY_RATE_LIMIT_MAX_KEYS);
  });

  it('NFR-07: a key over its limit is refused within the window and the cap is 10,000 keys', async () => {
    const l = new InMemoryRateLimiter();
    expect((await l.hit('k', 1, 60)).allowed).toBe(true);
    expect((await l.hit('k', 1, 60)).allowed).toBe(false);
    expect(IN_MEMORY_RATE_LIMIT_MAX_KEYS).toBe(10_000);
  });
});
