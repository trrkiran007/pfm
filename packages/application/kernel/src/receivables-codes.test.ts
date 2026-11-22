import { describe, expect, it } from 'vitest';
import { AppErrorCodes, httpStatusFor } from './index';

describe('I4 receivables error codes and their HTTP statuses (CLAUDE.md section 8)', () => {
  it.each([
    ['ENTITY_CHANGE_BLOCKED', 409],
    ['ENTITY_CHANGE_PENDING', 409],
    ['NUMBER_SERIES_IN_USE', 409],
  ])('RWA-01 / OQ-67 / OQ-68: %s is a conflict (%i)', (code, status) => {
    expect((AppErrorCodes as Record<string, string>)[code]).toBe(code);
    expect(httpStatusFor(code)).toBe(status);
  });

  it.each(['NUMBER_SERIES_EXHAUSTED', 'NO_COLLECTING_ENTITY'])(
    'BR-MNY-05 / RWA-01: %s is a business rule violation (422)',
    (code) => {
      expect((AppErrorCodes as Record<string, string>)[code]).toBe(code);
      expect(httpStatusFor(code)).toBe(422);
    },
  );
});
