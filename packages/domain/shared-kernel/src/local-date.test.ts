import { describe, expect, it } from 'vitest';
import {
  addDays,
  compareLocalDate,
  daysBetween,
  isLocalDate,
  isValidTimeZone,
  localDateInZone,
  parseLocalDate,
} from './local-date';

const d = parseLocalDate;

describe('BR-MNY-06 document dates use the property timezone', () => {
  it('BR-MNY-06: Asia/Kolkata date boundary at 18:30Z', () => {
    expect(localDateInZone(new Date('2026-03-31T18:29:59Z'), 'Asia/Kolkata')).toBe('2026-03-31');
    expect(localDateInZone(new Date('2026-03-31T18:30:00Z'), 'Asia/Kolkata')).toBe('2026-04-01');
    expect(localDateInZone(new Date('2026-03-31T18:30:00Z'), 'UTC')).toBe('2026-03-31');
  });

  it('BR-MNY-06: zones behind UTC show the previous day', () => {
    expect(localDateInZone(new Date('2026-01-01T03:00:00Z'), 'America/New_York')).toBe('2025-12-31');
  });

  it('BR-MNY-06: validates IANA zones', () => {
    expect(isValidTimeZone('Asia/Kolkata')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
  });
});

describe('BR-MNY-06 LocalDate parsing and arithmetic', () => {
  it('BR-MNY-06: parse accepts valid and rejects invalid calendar dates', () => {
    expect(d('2026-02-28')).toBe('2026-02-28');
    expect(d('2028-02-29')).toBe('2028-02-29');
    for (const bad of [
      '2026-02-30',
      '2026-02-29',
      '2026-13-01',
      '2026-00-10',
      '2026-04-31',
      '26-01-01',
      '2026-1-1',
      '',
      'x',
    ]) {
      expect(() => parseLocalDate(bad), bad).toThrow(TypeError);
      expect(isLocalDate(bad)).toBe(false);
    }
    expect(isLocalDate('2026-04-30')).toBe(true);
    expect(isLocalDate(20260430)).toBe(false);
  });

  it('BR-MNY-06: addDays across month, year and leap boundaries', () => {
    expect(addDays(d('2026-01-31'), 1)).toBe('2026-02-01');
    expect(addDays(d('2026-02-28'), 1)).toBe('2026-03-01');
    expect(addDays(d('2028-02-28'), 1)).toBe('2028-02-29');
    expect(addDays(d('2028-02-28'), 2)).toBe('2028-03-01');
    expect(addDays(d('2026-12-31'), 1)).toBe('2027-01-01');
    expect(addDays(d('2026-03-01'), -1)).toBe('2026-02-28');
    expect(addDays(d('2026-03-01'), 0)).toBe('2026-03-01');
    expect(addDays(d('2026-01-01'), 365)).toBe('2027-01-01');
    expect(() => addDays(d('2026-01-01'), 1.5)).toThrow(RangeError);
  });

  it('BR-MNY-06: daysBetween is signed and leap-aware', () => {
    expect(daysBetween(d('2026-01-01'), d('2026-01-31'))).toBe(30);
    expect(daysBetween(d('2026-01-31'), d('2026-01-01'))).toBe(-30);
    expect(daysBetween(d('2028-02-01'), d('2028-03-01'))).toBe(29);
    expect(daysBetween(d('2026-02-01'), d('2026-03-01'))).toBe(28);
    expect(daysBetween(d('2026-05-05'), d('2026-05-05'))).toBe(0);
  });

  it('BR-MNY-06: compareLocalDate orders chronologically', () => {
    expect(compareLocalDate(d('2026-01-01'), d('2026-01-02'))).toBe(-1);
    expect(compareLocalDate(d('2026-01-02'), d('2026-01-01'))).toBe(1);
    expect(compareLocalDate(d('2026-01-01'), d('2026-01-01'))).toBe(0);
  });
});
