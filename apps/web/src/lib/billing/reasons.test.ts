import { describe, expect, it } from 'vitest';
import messages from '../../messages/en.json';
import { RUN_REASON_CODES, runItemReasonKey, runItemStateKey, runWarningKey } from './reasons';

const keys = messages as Record<string, string>;

describe('BIL-05 run reason codes', () => {
  it('BIL-05: every exception, skip, poster refusal and warning code has a message', () => {
    for (const code of RUN_REASON_CODES) {
      expect(keys[runItemReasonKey(code)], code).toBeTruthy();
    }
    for (const code of ['VACANT_UNIT', 'LINE_AMOUNT_ZERO']) {
      expect(keys[runWarningKey(code)], code).toBeTruthy();
    }
  });

  it('BIL-05: an unknown code falls back to the generic reason, never to a raw code', () => {
    expect(runItemReasonKey('SOMETHING_NEW')).toBe('billing.reason.unknown');
    expect(runItemReasonKey(null)).toBe('billing.reason.unknown');
  });

  it('BIL-05: every run state has a label', () => {
    for (const state of ['previewed', 'awaiting_approval', 'posting', 'posted', 'failed', 'discarded']) {
      expect(keys[runItemStateKey(state)], state).toBeTruthy();
    }
  });
});
