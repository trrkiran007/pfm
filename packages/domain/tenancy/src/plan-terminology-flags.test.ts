import { describe, expect, it } from 'vitest';
import { DEFAULT_FLAGS, FeatureFlagKeys, isFeatureFlagKey, resolveFlags } from './feature-flags';
import { checkPlanLimit, PLAN_LIMIT_REACHED, validatePlanLimits, type PlanLimits } from './plan';
import { applyTerminologyPatch, isTerminologyKey, TerminologyKeys, validateTerminologyPatch } from './terminology';
import { isModuleCode } from './modules';
import { isTemplateCode } from './template';

const limits = (over: Partial<PlanLimits> = {}): PlanLimits => ({
  properties: 2,
  units: 500,
  members: 750,
  staffUsers: 10,
  monthlyNotifications: 10000,
  ...over,
});

describe('ORG-06 checkPlanLimit', () => {
  it('ORG-06: Given 1 of 2 properties, When adding one, Then allowed', () => {
    expect(checkPlanLimit(limits(), 'properties', 1).ok).toBe(true);
  });

  it('ORG-06: Given 2 of 2 properties, When adding one, Then PLAN_LIMIT_REACHED with limit, max and current', () => {
    const r = checkPlanLimit(limits(), 'properties', 2);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe(PLAN_LIMIT_REACHED);
      expect(r.error.code).toBe('PLAN_LIMIT_REACHED');
      expect(r.error.details).toEqual([{ limit: 'properties', max: 2, current: 2 }]);
      expect(r.error.message).toContain('2 properties');
    }
  });

  it('ORG-06: adding several at once counts them all (bulk invitations)', () => {
    expect(checkPlanLimit(limits({ staffUsers: 10 }), 'staffUsers', 8, 2).ok).toBe(true);
    expect(checkPlanLimit(limits({ staffUsers: 10 }), 'staffUsers', 8, 3).ok).toBe(false);
  });

  it('ORG-06: null means unlimited, however large the current usage', () => {
    for (const kind of ['properties', 'units', 'members', 'staffUsers', 'monthlyNotifications'] as const) {
      expect(checkPlanLimit(limits({ [kind]: null }), kind, 1_000_000, 1_000).ok, kind).toBe(true);
    }
  });

  it('ORG-06: a limit of zero blocks every add', () => {
    expect(checkPlanLimit(limits({ properties: 0 }), 'properties', 0).ok).toBe(false);
  });

  it.each([
    ['units', 'units'],
    ['members', 'members'],
    ['staffUsers', 'staff users'],
    ['monthlyNotifications', 'notifications a month'],
  ] as const)('ORG-06: message for %s is human readable', (kind, words) => {
    const r = checkPlanLimit(limits({ [kind]: 1 }), kind, 1);
    expect(!r.ok && r.error.message).toContain(words);
  });

  it('ORG-06: validatePlanLimits accepts integers >= 0 and null, nothing else', () => {
    expect(validatePlanLimits(limits({ units: null }))).toBe(true);
    expect(validatePlanLimits(limits({ units: -1 }))).toBe(false);
    expect(validatePlanLimits(limits({ units: 1.5 }))).toBe(false);
    expect(validatePlanLimits({ properties: 1 })).toBe(false);
    expect(validatePlanLimits(null)).toBe(false);
    expect(validatePlanLimits('x')).toBe(false);
  });
});

describe('ORG-05 terminology', () => {
  it('ORG-05: known keys with 1-40 character labels, or null to reset, are valid', () => {
    expect(validateTerminologyPatch({ unit: 'Apartment', members: 'Residents', 'structure.tower': null }).ok).toBe(
      true,
    );
    expect(validateTerminologyPatch({ unit: 'x'.repeat(40) }).ok).toBe(true);
  });

  it.each([
    ['unknown key', { bogus: 'x' }, 'terminology.bogus'],
    ['empty label', { unit: '' }, 'terminology.unit'],
    ['blank label', { unit: '   ' }, 'terminology.unit'],
    ['41 characters', { unit: 'x'.repeat(41) }, 'terminology.unit'],
    ['non-string', { unit: 5 }, 'terminology.unit'],
  ])('ORG-05: %s is rejected', (_n, patch, field) => {
    const r = validateTerminologyPatch(patch as Record<string, unknown>);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.details?.map((d) => d.field)).toContain(field);
  });

  it('ORG-05: applyTerminologyPatch sets trimmed labels and null removes the override', () => {
    const next = applyTerminologyPatch({ unit: 'Flat', member: 'Resident' }, { unit: ' Apartment ', member: null });
    expect(next).toEqual({ unit: 'Apartment' });
  });

  it('ORG-05: applyTerminologyPatch does not mutate the input', () => {
    const cur = { unit: 'Flat' };
    applyTerminologyPatch(cur, { unit: 'Villa' });
    expect(cur).toEqual({ unit: 'Flat' });
  });

  it('ORG-05: key guards', () => {
    expect(isTerminologyKey('structure.floor')).toBe(true);
    expect(isTerminologyKey('floor')).toBe(false);
    expect(TerminologyKeys).toContain('maintenance');
    expect(isModuleCode('billing')).toBe(true);
    expect(isModuleCode('nope')).toBe(false);
    expect(isTemplateCode('PUBLIC_MALL')).toBe(true);
    expect(isTemplateCode('MALL')).toBe(false);
  });
});

describe('ADM-05 feature flags resolution', () => {
  it('ADM-05: built-in defaults apply when nothing is stored', () => {
    expect(resolveFlags({}, {})).toEqual(DEFAULT_FLAGS);
    expect(Object.keys(DEFAULT_FLAGS).sort()).toEqual([...FeatureFlagKeys].sort());
  });

  it('ADM-05: platform default overrides the built-in default', () => {
    expect(resolveFlags({ 'iam.mfa': false }, {})['iam.mfa']).toBe(false);
    expect(resolveFlags({ 'iam.mfa': false }, {})['org.terminology']).toBe(true);
  });

  it('ADM-05: tenant override beats platform default in both directions', () => {
    expect(resolveFlags({ 'iam.mfa': false }, { 'iam.mfa': true })['iam.mfa']).toBe(true);
    expect(resolveFlags({ 'iam.mfa': true }, { 'iam.mfa': false })['iam.mfa']).toBe(false);
    expect(resolveFlags({}, { 'org.terminology': false })['org.terminology']).toBe(false);
  });

  it('ADM-05: a tenant override of false is not treated as missing', () => {
    expect(
      resolveFlags({ 'org.property_archive': true }, { 'org.property_archive': false })['org.property_archive'],
    ).toBe(false);
  });

  it('ADM-05: key guard', () => {
    expect(isFeatureFlagKey('iam.mfa')).toBe(true);
    expect(isFeatureFlagKey('iam.sso')).toBe(false);
    expect(isFeatureFlagKey(1)).toBe(false);
  });
});
