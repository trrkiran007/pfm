import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import messages from '../messages/en.json';
import { errorMessageKey } from './errors';
import { chargeHeadChoices, toPriceRulesBody, type PriceForm } from './price-form';

/**
 * I6 slice 1 fix (AMN-04, OQ-208, F2): the staff price form names the receivables charge head the fee is taxed under,
 * so a staff save sends it. The screen only shapes the request; the server checks the head again (API first).
 */
const HEAD = '0196f3c0-5555-7aaa-8bbb-000000000005';
const OTHER = '0196f3c0-5555-7aaa-8bbb-000000000006';
const base: PriceForm = {
  basis: 'per_slot',
  standard: '1500',
  deposit: '5000',
  weekend: '',
  peakOn: false,
  peakWeekdays: [6, 7],
  peakFrom: '17:00',
  peakTo: '21:00',
  peakAmount: '',
  chargeHeadId: HEAD,
};
const keys = messages as Record<string, string>;

describe('AMN-04 / OQ-208 / F2 the staff price form sends the charge head', () => {
  it('AMN-04 / F2: a paid save sends the chosen chargeHeadId with the version and the amounts in paise', () => {
    expect(toPriceRulesBody(base, 4)).toEqual({
      ok: true,
      body: {
        version: 4,
        basis: 'per_slot',
        standard: '150000',
        deposit: '500000',
        weekend: null,
        peak: null,
        chargeHeadId: HEAD,
      },
    });
  });

  it('AMN-04 / F2: a free save sends chargeHeadId null whatever was selected', () => {
    const r = toPriceRulesBody({ ...base, basis: 'free', standard: '0', deposit: '' }, 4);
    expect(r).toMatchObject({ ok: true, body: { basis: 'free', chargeHeadId: null } });
  });

  it('AMN-04 / OQ-208 / F2: a paid save without a head is refused on the chargeHeadId field before any request', () => {
    expect(toPriceRulesBody({ ...base, chargeHeadId: '' }, 4)).toEqual({ ok: false, field: 'chargeHeadId' });
  });

  it('AMN-04: a bad amount is refused on the money fields', () => {
    expect(toPriceRulesBody({ ...base, standard: '12.345' }, 4)).toEqual({ ok: false, field: 'money' });
  });

  it('AMN-04 / F2: the choices are the live heads; a stored head missing from the list stays selectable', () => {
    const heads = [{ id: OTHER, name: 'Amenity booking' }];
    expect(chargeHeadChoices(heads, OTHER)).toEqual([{ id: OTHER, label: 'Amenity booking' }]);
    expect(chargeHeadChoices(heads, HEAD)).toEqual([
      { id: OTHER, label: 'Amenity booking' },
      { id: HEAD, label: null },
    ]);
    expect(chargeHeadChoices(heads, null)).toEqual([{ id: OTHER, label: 'Amenity booking' }]);
  });

  it('AMN-04 / OQ-208: CHARGE_HEAD_REQUIRED has its own message and the form strings are in en.json', () => {
    expect(errorMessageKey('CHARGE_HEAD_REQUIRED')).toBe('errors.CHARGE_HEAD_REQUIRED');
    for (const k of [
      'errors.CHARGE_HEAD_REQUIRED',
      'amenities.chargeHead',
      'amenities.chargeHeadNone',
      'amenities.chargeHeadHelp',
      'amenities.chargeHeadRequired',
      'amenities.chargeHeadStored',
    ])
      expect(keys[k], k).toBeTruthy();
  });

  it('AMN-04 / F2: the amenity page builds its PUT body with toPriceRulesBody and reads the heads through the client', () => {
    const page = readFileSync(join(__dirname, '..', 'app', 'app', 'amenities', '[amenityId]', 'page.tsx'), 'utf8');
    expect(page).toContain('toPriceRulesBody(');
    expect(page).toContain("'/api/v1/properties/{propertyId}/charge-heads'");
    expect(page).toContain("t('amenities.chargeHead')");
  });
});
