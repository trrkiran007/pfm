import { describe, expect, it } from 'vitest';
import { OPENING_COLUMNS, readOpeningCsv, validateOpeningRow } from './opening-input';

const U = '0195f3a0-0000-7000-8000-0000000000aa';
const M = '0195f3a0-0000-7000-8000-0000000000bb';
const row = (cells: Record<string, string>) =>
  validateOpeningRow(2, { kind: 'due', unitId: U, memberId: '', amountMinor: '100', date: '2026-01-15', ...cells });

/** BIL-11 / OQ-74: the opening import file is read as one exact header and row checks with stable codes. */
describe('BIL-11 opening import file (pure)', () => {
  it('BIL-11: the header is exactly kind, unitId, memberId, amountMinor, date (any order, nothing missing or extra)', () => {
    expect(OPENING_COLUMNS).toEqual(['kind', 'unitId', 'memberId', 'amountMinor', 'date']);
    expect(readOpeningCsv(`unitId,kind,date,amountMinor,memberId\r\n${U},due,2026-01-15,100,\r\n`).ok).toBe(true);
    expect(readOpeningCsv('unit,amount\r\nA-1,100\r\n').ok).toBe(false);
    expect(readOpeningCsv(`kind,unitId,memberId,amountMinor,date,extra\r\n`).ok).toBe(false);
  });

  it('BIL-11: an empty file or a file with no data is refused', () => {
    expect(readOpeningCsv('').ok).toBe(false);
    expect(readOpeningCsv('kind,unitId,memberId,amountMinor,date\r\n').ok).toBe(true);
  });

  it('BIL-11: a valid due names one unit, a positive paise amount and the original due date', () => {
    expect(row({})).toEqual({
      ok: true,
      value: { row: 2, kind: 'due', party: { kind: 'unit', id: U }, amountMinor: 100n, date: '2026-01-15' },
    });
  });

  it('BIL-11: an upper-case unit or member UUID is the same party, normalised to lower case', () => {
    expect(row({ unitId: U.toUpperCase() })).toEqual({
      ok: true,
      value: { row: 2, kind: 'due', party: { kind: 'unit', id: U }, amountMinor: 100n, date: '2026-01-15' },
    });
    expect(row({ kind: 'advance', unitId: '', memberId: M.toUpperCase() })).toEqual({
      ok: true,
      value: { row: 2, kind: 'advance', party: { kind: 'member', id: M }, amountMinor: 100n, date: '2026-01-15' },
    });
  });

  it('BIL-11: an advance names one member; the row reports its kind as advance', () => {
    expect(row({ kind: 'advance', unitId: '', memberId: M })).toEqual({
      ok: true,
      value: { row: 2, kind: 'advance', party: { kind: 'member', id: M }, amountMinor: 100n, date: '2026-01-15' },
    });
  });

  it('BIL-11: each bad row gives the first fault: its field and a stable code', () => {
    expect(row({ kind: 'levy' })).toEqual({
      ok: false,
      error: expect.objectContaining({ field: 'kind', code: 'INVALID_KIND' }),
    });
    expect(row({ unitId: '', memberId: '' })).toEqual({
      ok: false,
      error: expect.objectContaining({ field: 'unitId', code: 'ONE_PARTY' }),
    });
    expect(row({ unitId: U, memberId: M })).toEqual({
      ok: false,
      error: expect.objectContaining({ field: 'unitId', code: 'ONE_PARTY' }),
    });
    expect(row({ unitId: 'A-1' })).toEqual({
      ok: false,
      error: expect.objectContaining({ field: 'unitId', code: 'INVALID_VALUE' }),
    });
    expect(row({ amountMinor: 'abc' })).toEqual({
      ok: false,
      error: expect.objectContaining({ field: 'amountMinor', code: 'INVALID_VALUE' }),
    });
    expect(row({ amountMinor: '0' })).toEqual({
      ok: false,
      error: expect.objectContaining({ field: 'amountMinor', code: 'INVALID_VALUE' }),
    });
    expect(row({ amountMinor: '9007199254740992' })).toEqual({
      ok: false,
      error: expect.objectContaining({ field: 'amountMinor', code: 'AMOUNT_OUT_OF_RANGE' }),
    });
    expect(row({ date: '2026-02-30' })).toEqual({
      ok: false,
      error: expect.objectContaining({ field: 'date', code: 'INVALID_DATE' }),
    });
    expect(row({ date: '15/01/2026' })).toEqual({
      ok: false,
      error: expect.objectContaining({ field: 'date', code: 'INVALID_DATE' }),
    });
  });
});
