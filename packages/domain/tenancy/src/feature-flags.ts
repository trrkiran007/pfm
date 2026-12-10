/**
 * Feature flags for P1 MVP slices (Q-12 ruling: P1 items are feature-flagged so they never block P0).
 * Platform default + optional per-tenant override (ADM-05).
 */
export const FeatureFlagKeys = [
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
  // I6 slice 0 (BKG-12, OQ-220): deposit release after the event; with the flag off the deposit is released in full.
  'bkg.deposit_release',
  // I7 slice 0 (COM-09, OQ-325, owner rule R1 / OQ-340): quiet hours; with the flag off nothing is held.
  'com.quiet_hours',
] as const;
export type FeatureFlagKey = (typeof FeatureFlagKeys)[number];

export const isFeatureFlagKey = (v: unknown): v is FeatureFlagKey =>
  typeof v === 'string' && (FeatureFlagKeys as readonly string[]).includes(v);

/** Built-in defaults used when no platform row exists (P1 MVP features ship enabled, except pay.convenience_fee: R1). */
export const DEFAULT_FLAGS: Readonly<Record<FeatureFlagKey, boolean>> = {
  'org.terminology': true,
  'org.property_archive': true,
  'iam.mfa': true,
  'prk.bulk_generation': true,
  'mem.family_invites': true,
  'amn.structure_link': true,
  'bkg.attendance': true,
  'bil.pro_rata': true,
  'prk.billing': true,
  // I5 slice 9 fix (owner ruling R1, 2026-11-29; OQ-08): off until the fee's tax treatment is ruled (migration 0083).
  'pay.convenience_fee': false,
  'pay.settlement_import': true,
  'rct.duplicate_reprint': true,
  // I6 slice 0 (OQ-220, migration 0090): on at platform level.
  'bkg.deposit_release': true,
  // I7 slice 0 (OQ-325, migration 0114): off at platform level until a property sets its window.
  'com.quiet_hours': false,
};

export type FlagState = Readonly<Record<FeatureFlagKey, boolean>>;

/** Effective flags: tenant override > platform default > built-in default. */
export function resolveFlags(
  platform: Readonly<Partial<Record<FeatureFlagKey, boolean>>>,
  tenant: Readonly<Partial<Record<FeatureFlagKey, boolean>>>,
): FlagState {
  return Object.fromEntries(FeatureFlagKeys.map((k) => [k, tenant[k] ?? platform[k] ?? DEFAULT_FLAGS[k]])) as FlagState;
}

export const FEATURE_DISABLED = 'FEATURE_DISABLED';
