import { describe, expect, it } from 'vitest';
import { DEFAULT_FLAGS, FeatureFlagKeys, isFeatureFlagKey, resolveFlags } from './feature-flags';

/**
 * I5 slice 1 (Q-12, OQ-08, OQ-99, OQ-97): the P1 payment flags exist, are on at platform level, and a tenant override switches
 * one off without touching the others. Built behind the flags in slices 9 (PAY-09, PAY-11, RCT-07).
 */
describe('I5 payment and receipt flags (Q-12, OQ-08, OQ-99)', () => {
  it.each(['pay.convenience_fee', 'pay.settlement_import', 'rct.duplicate_reprint'] as const)(
    'Q-12: %s is a known P1 flag, on by default at platform level',
    (flag) => {
      expect(isFeatureFlagKey(flag)).toBe(true);
      expect(FeatureFlagKeys).toContain(flag);
      expect(DEFAULT_FLAGS[flag]).toBe(true);
    },
  );

  it('Q-12: a tenant override switches pay.convenience_fee off and leaves the other payment flags on', () => {
    const flags = resolveFlags({}, { 'pay.convenience_fee': false });
    expect(flags['pay.convenience_fee']).toBe(false);
    expect(flags['pay.settlement_import']).toBe(true);
    expect(flags['rct.duplicate_reprint']).toBe(true);
  });
});
