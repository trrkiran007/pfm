import { describe, expect, it } from 'vitest';
import { DEFAULT_FLAGS, FeatureFlagKeys, isFeatureFlagKey, resolveFlags } from './feature-flags';

/**
 * I7 slice 0 fix pass (COM-09, Q-12, OQ-325, owner rule R1 / OQ-340): the P1 quiet-hours flag exists, is off by default at
 * platform level, and is appended after every earlier key, each of which keeps its index. Built behind the flag in I7 slice 8.
 */
const I6_KEYS = [
  'org.terminology',
  'org.property_archive',
  'iam.mfa',
  'prk.bulk_generation',
  'mem.family_invites',
  'amn.structure_link',
  'bkg.attendance',
  'bil.pro_rata',
  'prk.billing',
  'pay.convenience_fee',
  'pay.settlement_import',
  'rct.duplicate_reprint',
  'bkg.deposit_release',
];

describe('COM-09 / OQ-325 the quiet-hours flag', () => {
  it('COM-09: com.quiet_hours is a known P1 flag, off by default at platform level (OQ-325)', () => {
    expect(isFeatureFlagKey('com.quiet_hours')).toBe(true);
    expect(DEFAULT_FLAGS['com.quiet_hours']).toBe(false);
  });

  it('COM-09: a tenant override switches it on and leaves the other flags as they were', () => {
    const flags = resolveFlags({ 'com.quiet_hours': false }, { 'com.quiet_hours': true });
    expect(flags['com.quiet_hours']).toBe(true);
    expect(flags['bkg.deposit_release']).toBe(true);
    expect(resolveFlags({}, {})['com.quiet_hours']).toBe(false);
  });

  it('R1 / OQ-340: the flag is appended; every earlier key keeps its index', () => {
    expect(FeatureFlagKeys.slice(0, I6_KEYS.length)).toEqual(I6_KEYS);
    expect(FeatureFlagKeys.indexOf('com.quiet_hours')).toBe(I6_KEYS.length);
  });
});
