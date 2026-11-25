import { describe, expect, it } from 'vitest';
import { unitCodesOf } from './consumer';

const UNIT_A = '0196f4f0-0000-7aaa-8bbb-00000000000a';
const UNIT_B = '0196f4f0-0000-7aaa-8bbb-00000000000b';

describe('BR-ACC-02 consumer unit labels', () => {
  it('BR-ACC-02: the unit codes of the consumer’s own units, keyed by unit id (a unit with no code is left out)', () => {
    expect(
      unitCodesOf([
        { unitId: UNIT_A, unitCode: 'A-101' },
        { unitId: UNIT_B, unitCode: null },
      ]),
    ).toEqual({ [UNIT_A]: 'A-101' });
  });

  it('BR-ACC-02: an empty unit list gives no labels', () => {
    expect(unitCodesOf([])).toEqual({});
  });
});
