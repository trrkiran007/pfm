import { describe, expect, it } from 'vitest';
import { fromAmenityRules, toRulesBody, type RulesForm } from './amenity-rules';

const base: RulesForm = {
  occupancyTypes: ['owner', 'tenant_occupant'],
  memberOnly: false,
  blockDefaulters: false,
  defaulterDays: '60',
  advanceWindowDays: '30',
  minNoticeMinutes: '60',
  maxActivePerUnit: '2',
  maxActivePerMember: '',
  maxHoursPerWeek: '6',
};

describe('AMN-05 eligibility and AMN-06 limits form', () => {
  it('AMN-05: at least one occupancy type is required; the field is named in the refusal', () => {
    const r = toRulesBody({ ...base, occupancyTypes: [] });
    expect(r).toEqual({ ok: false, field: 'occupancyTypes' });
  });

  it('AMN-05: the defaulter days are kept but only sent as a number when the block is on', () => {
    const on = toRulesBody({ ...base, blockDefaulters: true, defaulterDays: '90' });
    expect(on).toMatchObject({ ok: true, value: { eligibility: { blockDefaulters: true, defaulterDays: 90 } } });
    const off = toRulesBody({ ...base, blockDefaulters: false, defaulterDays: '90' });
    expect(off).toMatchObject({ ok: true, value: { eligibility: { blockDefaulters: false, defaulterDays: 90 } } });
  });

  it('AMN-05: defaulter days must be whole days from 1 to 365', () => {
    expect(toRulesBody({ ...base, defaulterDays: '0' })).toEqual({ ok: false, field: 'defaulterDays' });
    expect(toRulesBody({ ...base, defaulterDays: '366' })).toEqual({ ok: false, field: 'defaulterDays' });
    expect(toRulesBody({ ...base, defaulterDays: '60.5' })).toEqual({ ok: false, field: 'defaulterDays' });
  });

  it('AMN-06: a blank per-unit or per-member cap is no cap (null); a blank weekly-hours cap is null too', () => {
    const r = toRulesBody({ ...base, maxActivePerUnit: '', maxActivePerMember: '', maxHoursPerWeek: '' });
    expect(r).toMatchObject({
      ok: true,
      value: { limits: { maxActivePerUnit: null, maxActivePerMember: null, maxHoursPerWeek: null } },
    });
  });

  it('AMN-06: caps are whole numbers in their contract range; zero or text is refused with the field named', () => {
    expect(toRulesBody({ ...base, maxActivePerUnit: '0' })).toEqual({ ok: false, field: 'maxActivePerUnit' });
    expect(toRulesBody({ ...base, maxActivePerMember: 'two' })).toEqual({ ok: false, field: 'maxActivePerMember' });
    expect(toRulesBody({ ...base, maxHoursPerWeek: '169' })).toEqual({ ok: false, field: 'maxHoursPerWeek' });
  });

  it('AMN-06: advance window (1 to 365 days) and minimum notice (0 to 10080 minutes) are required numbers', () => {
    expect(toRulesBody({ ...base, advanceWindowDays: '' })).toEqual({ ok: false, field: 'advanceWindowDays' });
    expect(toRulesBody({ ...base, advanceWindowDays: '0' })).toEqual({ ok: false, field: 'advanceWindowDays' });
    expect(toRulesBody({ ...base, minNoticeMinutes: '-1' })).toEqual({ ok: false, field: 'minNoticeMinutes' });
    expect(toRulesBody({ ...base, minNoticeMinutes: '0' })).toMatchObject({
      ok: true,
      value: { limits: { minNoticeMinutes: 0 } },
    });
  });

  it('AMN-05: membership plans are reserved (OQ-37): the body never carries them', () => {
    const r = toRulesBody(base);
    expect(r).toMatchObject({ ok: true });
    if (r.ok) expect(r.value.eligibility).not.toHaveProperty('reservedPlanCodes');
  });

  it('AMN-05/06: the form reads what the amenity stores, including null caps', () => {
    const form = fromAmenityRules(
      { occupancyTypes: ['family'], memberOnly: true, blockDefaulters: true, defaulterDays: 45, reservedPlanCodes: [] },
      {
        advanceWindowDays: 14,
        minNoticeMinutes: 30,
        maxActivePerUnit: null,
        maxActivePerMember: 3,
        maxHoursPerWeek: null,
      },
    );
    expect(form).toEqual({
      occupancyTypes: ['family'],
      memberOnly: true,
      blockDefaulters: true,
      defaulterDays: '45',
      advanceWindowDays: '14',
      minNoticeMinutes: '30',
      maxActivePerUnit: '',
      maxActivePerMember: '3',
      maxHoursPerWeek: '',
    });
  });
});
