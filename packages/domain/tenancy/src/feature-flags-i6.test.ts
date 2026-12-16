import { describe, expect, it } from 'vitest';
import { DEFAULT_FLAGS, FeatureFlagKeys, isFeatureFlagKey, resolveFlags } from './feature-flags';

/**
 * I6 slice 0 (BKG-12, Q-12, OQ-220): the P1 deposit release flag exists and is on by default at platform level; a tenant
 * override switches it off without touching the other booking flag. Built behind the flag in I6 slice 8.
 */
describe('BKG-12 / OQ-220 the deposit release flag', () => {
  it('BKG-12: bkg.deposit_release is a known P1 flag, on by default at platform level (OQ-220)', () => {
    expect(isFeatureFlagKey('bkg.deposit_release')).toBe(true);
    expect(FeatureFlagKeys).toContain('bkg.deposit_release');
    expect(DEFAULT_FLAGS['bkg.deposit_release']).toBe(true);
  });

  it('BKG-12: a tenant override switches bkg.deposit_release off and leaves bkg.attendance on', () => {
    const flags = resolveFlags({}, { 'bkg.deposit_release': false });
    expect(flags['bkg.deposit_release']).toBe(false);
    expect(flags['bkg.attendance']).toBe(true);
  });

  // A15 (owner rule R1, OQ-340): later flags are appended after this one, so it is no longer required to be the last key.
  it('Q-12: the flag is appended after the I5 flags; every earlier key keeps its place', () => {
    expect(FeatureFlagKeys.indexOf('bkg.deposit_release')).toBe(12);
    expect(FeatureFlagKeys.indexOf('rct.duplicate_reprint')).toBe(11);
  });
});
