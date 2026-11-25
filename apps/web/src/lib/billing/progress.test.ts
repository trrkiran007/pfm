import { describe, expect, it } from 'vitest';
import {
  EXPORT_POLL_LIMIT,
  exportPollDue,
  exportPollRetry,
  pollAfterFailure,
  exportPollStep,
  pollStep,
  progressCounts,
  runStalled,
  STALL_AFTER_UNCHANGED_POLLS,
  UNCHANGED_POLLS_LIMIT,
  type RunSnapshot,
} from './progress';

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

describe('m8 run progress does not call a busy run stalled', () => {
  it('m8: a posting run that the server keeps answering is not stalled before the documented bound', () => {
    expect(STALL_AFTER_UNCHANGED_POLLS).toBeGreaterThan(UNCHANGED_POLLS_LIMIT);
    let unchanged = 0;
    for (let poll = 1; poll < STALL_AFTER_UNCHANGED_POLLS; poll += 1) {
      const step = pollStep(run(), run(), unchanged, STALL_AFTER_UNCHANGED_POLLS);
      unchanged = step.unchanged;
      expect(step.poll, `poll ${poll}`).toBe(true);
      expect(runStalled(run().state, unchanged), `poll ${poll}`).toBe(false);
    }
  });

  it('m8: a run that has not moved for the whole bound is reported as stalled and polling stops', () => {
    const step = pollStep(run(), run(), STALL_AFTER_UNCHANGED_POLLS - 1, STALL_AFTER_UNCHANGED_POLLS);
    expect(step.poll).toBe(false);
    expect(runStalled('posting', step.unchanged)).toBe(true);
  });

  it('m8: a run that is not posting is never reported as stalled', () => {
    expect(runStalled('posted', STALL_AFTER_UNCHANGED_POLLS)).toBe(false);
  });

  it('m8: the bound is documented as sixty seconds of polling', () => {
    expect(STALL_AFTER_UNCHANGED_POLLS * 2000).toBe(60_000);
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

/** m-f: a failed or thrown poll of a posting run is not the end of the run; it is retried within the bound, then reported. */
describe('m-f a failed poll of a posting run', () => {
  it('m-f: a failed poll keeps polling until the bound, then stops', () => {
    let failures = 0;
    const polls: boolean[] = [];
    for (let i = 0; i < 6; i++) {
      const step = pollAfterFailure(failures, 3);
      failures = step.failures;
      polls.push(step.poll);
    }
    expect(polls).toEqual([true, true, true, false, false, false]);
  });
});

/** m-g: a statement export is not polled past the attempt limit, whatever state the screen re-renders with. */
describe('m-g the export poll stops at the limit', () => {
  it('m-g: a requested export is polled below the limit and not at or past it', () => {
    expect(exportPollDue('requested', EXPORT_POLL_LIMIT - 1)).toBe(true);
    expect(exportPollDue('requested', EXPORT_POLL_LIMIT)).toBe(false);
    expect(exportPollDue('requested', EXPORT_POLL_LIMIT + 1)).toBe(false);
  });

  it('m-g: a rendered export is never polled', () => {
    expect(exportPollDue('rendered', 0)).toBe(false);
  });
});

/** m2: an export poll that gets no data, or a rejected one, is retried within the bound and then the screen shows its error. */
describe('m2 a failed export poll is retried, then reported', () => {
  it('m2: a failed export poll retries until the bound, then stops with the error', () => {
    let failures = 0;
    const retries: boolean[] = [];
    for (let i = 0; i < 5; i++) {
      const step = exportPollRetry(failures);
      failures = step.failures;
      retries.push(step.retry);
    }
    expect(retries).toEqual([true, true, true, false, false]);
  });
});
