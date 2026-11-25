import { describe, expect, it } from 'vitest';
import { validateCancelInvoice, validateCreateInvoice } from './invoice-input';

/**
 * Independent contract-tester checks for I4 slice 2 input (BIL-08, BIL-10, BR-MNY-01, ADR-0008): boundaries of every field,
 * from the contract, never from the validator. Money arrives as integer paise and leaves as bigint.
 */
const UNIT = '0196f3a0-0000-7000-8000-00000000000a';
const ok = (over: Record<string, unknown> = {}) => ({
  description: 'Levy',
  hsnSac: null,
  taxRateBp: 0,
  amountMinor: 1,
  ...over,
});
const make = (lines: unknown[], target: unknown = { unitId: UNIT }) => validateCreateInvoice({ target, lines });

describe('BR-MNY-01 amounts: integers of paise only, converted to bigint', () => {
  it.each([1, 2, 99, 1_000_000_000_000])('BR-MNY-01: %i paise is accepted and becomes a bigint', (n) => {
    const r = make([ok({ amountMinor: n })]);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.lines[0]!.amountMinor).toBe(BigInt(n));
  });
  it.each([
    0,
    -1,
    0.5,
    1.0000001,
    1_000_000_000_001,
    2 ** 53,
    2 ** 53 + 2,
    Number.MAX_SAFE_INTEGER,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    '100',
    '1e3',
    null,
    undefined,
    10n,
    true,
    [],
    {},
  ])('BR-MNY-01: an amount of %s is refused', (n) => {
    expect(make([ok({ amountMinor: n })]).ok).toBe(false);
  });
  it.each([0, 1800, 10_000])('BR-MNY-02: a rate of %i bp is accepted', (n) => {
    expect(make([ok({ taxRateBp: n })]).ok).toBe(true);
  });
  it.each([-1, 10_001, 18.5, '18', null, Number.NaN, Number.POSITIVE_INFINITY])(
    'BR-MNY-02: a rate of %s bp is refused',
    (n) => {
      expect(make([ok({ taxRateBp: n })]).ok).toBe(false);
    },
  );
});

describe('BIL-08 shape: one target, 1 to 50 lines, no unknown field (ADR-0008)', () => {
  it('BIL-08: 1 and 50 lines pass; 0 and 51 fail', () => {
    expect(make(Array.from({ length: 1 }, () => ok())).ok).toBe(true);
    expect(make(Array.from({ length: 50 }, () => ok())).ok).toBe(true);
    expect(make([]).ok).toBe(false);
    expect(make(Array.from({ length: 51 }, () => ok())).ok).toBe(false);
  });
  it('BIL-08: the description is trimmed and bounded at 200', () => {
    const r = make([ok({ description: '  Levy  ' })]);
    expect(r.ok && r.value.lines[0]!.description).toBe('Levy');
    expect(make([ok({ description: 'x'.repeat(200) })]).ok).toBe(true);
    expect(make([ok({ description: 'x'.repeat(201) })]).ok).toBe(false);
    expect(make([ok({ description: '   ' })]).ok).toBe(false);
    expect(make([ok({ description: 5 })]).ok).toBe(false);
  });
  it.each(['98', '99871312', '0000'])('BIL-07: HSN/SAC %s is 2 to 8 digits', (v) => {
    expect(make([ok({ hsnSac: v })]).ok).toBe(true);
  });
  it.each(['9', '123456789', '12 34', '12a4', '', ' 1234', '１２３４', 1234])('BIL-07: HSN/SAC %s is refused', (v) => {
    expect(make([ok({ hsnSac: v })]).ok).toBe(false);
  });
  it('BIL-08: exactly one of unitId and memberId, each an id', () => {
    expect(make([ok()], { memberId: UNIT }).ok).toBe(true);
    expect(make([ok()], {}).ok).toBe(false);
    expect(make([ok()], { unitId: UNIT, memberId: UNIT }).ok).toBe(false);
    expect(make([ok()], { unitId: 'INV/2627/000001' }).ok).toBe(false);
    expect(make([ok()], { unitId: UNIT.replace(/a$/, 'g') }).ok).toBe(false);
    expect(make([ok()], null).ok).toBe(false);
    expect(make([ok()], [UNIT]).ok).toBe(false);
    expect(make([ok()], { unitId: null }).ok).toBe(false);
  });
  it.each([
    [{ number: 'INV/2627/000001' }],
    [{ invoiceNumber: 'INV/2627/000001' }],
    [{ currency: 'INR' }],
    [{ status: 'posted' }],
    [{ issueDate: '2026-01-01' }],
    [{ dueDate: '2026-01-01' }],
    [{ totalMinor: 1 }],
    [{ __proto__: { x: 1 }, id: 'x' }],
  ])('ADR-0008: an unknown top-level field %j is refused', (extra) => {
    expect(validateCreateInvoice({ target: { unitId: UNIT }, lines: [ok()], ...extra }).ok).toBe(false);
  });
  it('ADR-0008: an unknown field inside a line or the target is refused', () => {
    expect(make([ok({ number: 'x' })]).ok).toBe(false);
    expect(make([ok({ taxMinor: 5 })]).ok).toBe(false);
    expect(make([ok()], { unitId: UNIT, number: 'INV/2627/000001' }).ok).toBe(false);
  });
  it.each([null, undefined, 'x', 5, [], [{}]])('BIL-08: a body of %j is refused', (b) => {
    expect(validateCreateInvoice(b).ok).toBe(false);
  });
});

describe('BIL-10 cancel input: a reason of 1 to 300 characters and a whole version from 1', () => {
  it('BIL-10: boundaries', () => {
    expect(validateCancelInvoice({ reason: 'x', version: 1 }).ok).toBe(true);
    expect(validateCancelInvoice({ reason: 'x'.repeat(300), version: 1 }).ok).toBe(true);
    expect(validateCancelInvoice({ reason: 'x'.repeat(301), version: 1 }).ok).toBe(false);
    expect(validateCancelInvoice({ reason: '   ', version: 1 }).ok).toBe(false);
    expect(validateCancelInvoice({ reason: 'x', version: 0 }).ok).toBe(false);
    expect(validateCancelInvoice({ reason: 'x', version: 1.5 }).ok).toBe(false);
    expect(validateCancelInvoice({ reason: 'x', version: '1' }).ok).toBe(false);
    expect(validateCancelInvoice({ reason: 'x', version: 2 ** 53 }).ok).toBe(false);
    expect(validateCancelInvoice({ reason: 'x' }).ok).toBe(false);
    expect(validateCancelInvoice({ version: 1 }).ok).toBe(false);
    expect(validateCancelInvoice({ reason: 'x', version: 1, number: 'INV/2627/000001' }).ok).toBe(false);
    expect(validateCancelInvoice(null).ok).toBe(false);
  });
  it('BIL-10: the reason is stored trimmed', () => {
    const r = validateCancelInvoice({ reason: '  wrong unit  ', version: 3 });
    expect(r.ok && r.value).toEqual({ reason: 'wrong unit', version: 3 });
  });
});
