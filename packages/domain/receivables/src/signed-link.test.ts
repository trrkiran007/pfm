import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SIGNED_LINK_SECONDS,
  SIGNED_LINK_MAX_SECONDS,
  SIGNED_LINK_MIN_SECONDS,
  signedLinkSecondsOf,
} from './signed-link';

describe('API-07 the signed-link lifetime is a stored setting with its own default (R1)', () => {
  it('API-07: the default lifetime is 300 seconds and the bounds are 60 to 900', () => {
    expect(DEFAULT_SIGNED_LINK_SECONDS).toBe(300);
    expect(SIGNED_LINK_MIN_SECONDS).toBe(60);
    expect(SIGNED_LINK_MAX_SECONDS).toBe(900);
  });

  it('API-07: only whole seconds from 60 to 900 are accepted; anything else is a validation failure', () => {
    for (const ok of [60, 300, 900]) expect(signedLinkSecondsOf(ok).ok).toBe(true);
    for (const bad of [59, 901, 0, -1, 300.5, Number.NaN, '300', null, undefined]) {
      const r = signedLinkSecondsOf(bad as number);
      expect(r.ok, String(bad)).toBe(false);
      expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    }
  });
});
