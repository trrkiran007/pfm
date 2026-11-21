import { describe, expect, it } from 'vitest';
import { FixedClock } from './clock';

describe('Section 4 deterministic clock', () => {
  it('Section 4: FixedClock returns the start instant and does not advance on its own', () => {
    const c = new FixedClock(new Date('2026-04-01T00:00:00Z'));
    expect(c.now().toISOString()).toBe('2026-04-01T00:00:00.000Z');
    expect(c.now().toISOString()).toBe('2026-04-01T00:00:00.000Z');
  });

  it('Section 4: set and advanceMs move time; returned dates are copies', () => {
    const start = new Date('2026-04-01T00:00:00Z');
    const c = new FixedClock(start);
    start.setUTCFullYear(2000);
    expect(c.now().getUTCFullYear()).toBe(2026);
    c.now().setUTCFullYear(1999);
    expect(c.now().getUTCFullYear()).toBe(2026);
    c.advanceMs(86_400_000);
    expect(c.now().toISOString()).toBe('2026-04-02T00:00:00.000Z');
    c.set(new Date('2027-01-01T00:00:00Z'));
    expect(c.now().toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });
});
