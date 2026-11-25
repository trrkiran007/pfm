import { describe, expect, it } from 'vitest';
import { exportPollStep, pollStep, progressCounts, type RunSnapshot } from './progress';

const run = (over: Partial<RunSnapshot> = {}): RunSnapshot => ({
  state: 'posting',
  version: 3,
  counts: { items: 200, ready: 200, posted: 0, skipped: 0, exception: 0 },
  ...over,
});

describe('BIL-05 run progress', () => {
  it('BIL-05: polling continues while the run is posting and its counts move', () => {
    const first = pollStep(null, run(), 0);
    expect(first).toEqual({ poll: true, unchanged: 0 });
    const moved = pollStep(
      run(),
      run({ counts: { items: 200, ready: 100, posted: 100, skipped: 0, exception: 0 } }),
      0,
    );
    expect(moved).toEqual({ poll: true, unchanged: 0 });
  });

  it('BIL-05: polling stops after three polls with no change', () => {
    let unchanged = 0;
    let step = pollStep(run(), run(), unchanged);
    unchanged = step.unchanged;
    expect(step.poll).toBe(true);
    step = pollStep(run(), run(), unchanged);
    unchanged = step.unchanged;
    expect(step.poll).toBe(true);
    step = pollStep(run(), run(), unchanged);
    expect(step).toEqual({ poll: false, unchanged: 3 });
  });

  it('BIL-05: polling stops as soon as the run leaves posting', () => {
    expect(pollStep(run(), run({ state: 'posted', version: 4 }), 0)).toEqual({ poll: false, unchanged: 0 });
    expect(pollStep(run(), run({ state: 'failed', version: 4 }), 0)).toEqual({ poll: false, unchanged: 0 });
  });

  it('BIL-05: progress shows posted, exception and skipped counts and what remains', () => {
    expect(progressCounts({ items: 200, ready: 150, posted: 40, skipped: 6, exception: 4 })).toEqual({
      total: 200,
      processed: 50,
      remaining: 150,
      posted: 40,
      exception: 4,
      skipped: 6,
    });
  });
});

describe('BIL-13 statement export polling', () => {
  it('BIL-13: polling stops once the export is rendered', () => {
    expect(exportPollStep('requested', 1)).toEqual({ poll: true });
    expect(exportPollStep('rendered', 1)).toEqual({ poll: false });
  });

  it('BIL-13: polling stops after the attempt limit', () => {
    expect(exportPollStep('requested', 30, 30)).toEqual({ poll: false });
  });
});
