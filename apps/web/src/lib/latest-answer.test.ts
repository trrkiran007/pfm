import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyLatest } from './latest-answer';

/**
 * OQ-356 (I6-hotfix, BKG-01, BR-BKG-06, E2E-08): the staff new-booking screen first reads today's availability when the
 * amenity is chosen, then the chosen day's. When today's answer lands after the chosen day's, the screen showed "Nothing is
 * open on this day" for an open day. Only the answer of the read still current may reach the screen.
 *
 * The web app has no DOM test environment (vitest runs in node; component tests render static markup, which runs no
 * effects), so the effect's read is driven here the way React drives it: run, cleanup when a dependency changes, run again.
 * Synthetic values only.
 */
type Answer = { data?: { day: string }; error?: { code: string } };

function deferred() {
  let resolve!: (a: Answer) => void;
  const promise = new Promise<Answer>((ok) => (resolve = ok));
  return { promise, resolve };
}

const settle = () => new Promise((ok) => setTimeout(ok, 0));

describe('OQ-356 BKG-01 availability answers out of order', () => {
  it('OQ-356 / BKG-01: today answered after the chosen day leaves the chosen day on screen', async () => {
    const shown: string[] = [];
    const errors: unknown[] = [];
    const today = deferred();
    const chosen = deferred();
    // The amenity is chosen: today's read starts. The day is filled: React cleans up that effect and runs it again.
    const cleanupToday = applyLatest(
      () => today.promise,
      (d) => shown.push(d.day),
      (e) => errors.push(e),
    );
    cleanupToday();
    applyLatest(
      () => chosen.promise,
      (d) => shown.push(d.day),
      (e) => errors.push(e),
    );
    chosen.resolve({ data: { day: '2026-12-28' } });
    await settle();
    today.resolve({ data: { day: '2026-12-27' } });
    await settle();
    expect(shown).toEqual(['2026-12-28']);
    expect(errors).toEqual([]);
  });

  it('OQ-356 / BKG-01: an error of a read no longer current is not shown either', async () => {
    const errors: unknown[] = [];
    const stale = deferred();
    applyLatest(
      () => stale.promise,
      () => undefined,
      (e) => errors.push(e),
    )();
    stale.resolve({ error: { code: 'INTERNAL' } });
    await settle();
    expect(errors).toEqual([]);
  });

  it('OQ-356 / BKG-01: the current read applies its answer, or its error', async () => {
    const shown: string[] = [];
    const errors: unknown[] = [];
    const ok = deferred();
    const bad = deferred();
    applyLatest(
      () => ok.promise,
      (d) => shown.push(d.day),
      (e) => errors.push(e),
    );
    applyLatest(
      () => bad.promise,
      (d) => shown.push(d.day),
      (e) => errors.push(e),
    );
    ok.resolve({ data: { day: '2026-12-28' } });
    bad.resolve({ error: { code: 'NOT_FOUND' } });
    await settle();
    expect(shown).toEqual(['2026-12-28']);
    expect(errors).toEqual([{ code: 'NOT_FOUND' }]);
  });

  it('OQ-356 / BR-BKG-06: the staff new-booking and the consumer booking screens read availability through applyLatest, returned as the effect cleanup', () => {
    for (const page of ['app/app/bookings/new/page.tsx', 'app/app/book/[amenityId]/page.tsx']) {
      const source = readFileSync(join(__dirname, '..', page), 'utf8');
      const effect = /useEffect\(\(\) => \{[^]*?\}, \[[^\]]*\]\);/g;
      const reads = (source.match(effect) ?? []).filter((e) => e.includes('/availability'));
      expect(reads, page).toHaveLength(1);
      expect(reads[0], page).toMatch(/return applyLatest\(/);
    }
  });
});
