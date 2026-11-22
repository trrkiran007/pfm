import { describe, expect, it } from 'vitest';
import { DEFAULT_FLAGS, FeatureFlagKeys, isFeatureFlagKey, resolveFlags } from './feature-flags';

describe('I4 billing flags (BIL-14, PRK-09, Q-12)', () => {
  it('BIL-14: bil.pro_rata is a known P1 flag, on by default at platform level', () => {
    expect(isFeatureFlagKey('bil.pro_rata')).toBe(true);
    expect(FeatureFlagKeys).toContain('bil.pro_rata');
    expect(DEFAULT_FLAGS['bil.pro_rata']).toBe(true);
  });

  it('PRK-09: prk.billing is a known P1 flag, on by default at platform level', () => {
    expect(isFeatureFlagKey('prk.billing')).toBe(true);
    expect(FeatureFlagKeys).toContain('prk.billing');
    expect(DEFAULT_FLAGS['prk.billing']).toBe(true);
  });

  it('BIL-14: a tenant override switches bil.pro_rata off without touching the platform default', () => {
    expect(resolveFlags({ 'bil.pro_rata': true }, { 'bil.pro_rata': false })['bil.pro_rata']).toBe(false);
  });
});
