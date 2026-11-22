import { describe, expect, it } from 'vitest';
import { checkedCursor } from './cursor';

const ID = '01936f00-0000-7000-8000-000000000001';
const AT = '2026-11-22T10:00:00.000Z';

describe('API-08 cursor values are checked before they reach SQL', () => {
  it('API-08: Given values of the expected kinds, When checked, Then they are returned unchanged', () => {
    expect(checkedCursor([AT, ID], ['instant', 'uuid'])).toEqual([AT, ID]);
    expect(checkedCursor(['Party Hall', ID], ['text', 'uuid'])).toEqual(['Party Hall', ID]);
    expect(checkedCursor(['', ID], ['text', 'uuid'])).toEqual(['', ID]);
  });

  it.each([
    ['a bad uuid', [AT, 'y']],
    ['36 dashes', [AT, '-'.repeat(36)]],
    ['an impossible date', ['2026-02-31T10:00:00.000Z', ID]],
    ['a year the encoder never writes', ['+275760-09-13T00:00:00.000Z', ID]],
    ['a non-ISO time', ['tomorrow', ID]],
    ['too few values', [AT]],
    ['too many values', [AT, ID, ID]],
    ['a non-string', [1, ID]],
    ['not an array', 'x'],
  ])('API-08: Given %s, When checked, Then the cursor is rejected', (_name, value) => {
    expect(checkedCursor(value, ['instant', 'uuid'])).toBeNull();
  });

  it('API-08: Given text with a NUL, When checked, Then it is rejected (PostgreSQL text cannot hold it)', () => {
    expect(checkedCursor([`a${String.fromCharCode(0)}b`, ID], ['text', 'uuid'])).toBeNull();
  });
});
