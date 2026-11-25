import { describe, expect, it } from 'vitest';
import { validateCancelInvoice, validateCreateInvoice } from './invoice-input';

const UNIT = '0196f3a0-0000-7000-8000-00000000000a';
const MEMBER = '0196f3a0-0000-7000-8000-00000000000b';

const line = (over: Record<string, unknown> = {}) => ({
  description: 'Maintenance charge',
  hsnSac: '998713',
  taxRateBp: 1800,
  amountMinor: 100_000,
  ...over,
});

const body = (over: Record<string, unknown> = {}) => ({
  target: { unitId: UNIT },
  lines: [line()],
  ...over,
});

describe('BIL-08 ad-hoc invoice input: one target, lines, money as integer paise', () => {
  it('BIL-08: a unit target with one line is valid and the amount becomes bigint paise', () => {
    const r = validateCreateInvoice(body());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.target).toEqual({ kind: 'unit', id: UNIT });
    expect(r.value.lines).toEqual([
      { description: 'Maintenance charge', hsnSac: '998713', taxRateBp: 1800n, amountMinor: 100_000n },
    ]);
  });

  it('BIL-08: a member target is valid', () => {
    const r = validateCreateInvoice(body({ target: { memberId: MEMBER } }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.target).toEqual({ kind: 'member', id: MEMBER });
  });

  it('BIL-08: naming both a unit and a member, or neither, is a validation error', () => {
    const both = validateCreateInvoice(body({ target: { unitId: UNIT, memberId: MEMBER } }));
    expect(both.ok).toBe(false);
    const neither = validateCreateInvoice(body({ target: {} }));
    expect(neither.ok).toBe(false);
  });

  it('BIL-08: at least one line and at most 50 lines', () => {
    expect(validateCreateInvoice(body({ lines: [] })).ok).toBe(false);
    expect(validateCreateInvoice(body({ lines: Array.from({ length: 51 }, () => line()) })).ok).toBe(false);
    expect(validateCreateInvoice(body({ lines: Array.from({ length: 50 }, () => line()) })).ok).toBe(true);
  });

  it('BR-MNY-01: an amount must be a positive safe integer of paise (no fractions, no strings, no zero)', () => {
    expect(validateCreateInvoice(body({ lines: [line({ amountMinor: 0 })] })).ok).toBe(false);
    expect(validateCreateInvoice(body({ lines: [line({ amountMinor: -1 })] })).ok).toBe(false);
    expect(validateCreateInvoice(body({ lines: [line({ amountMinor: 10.5 })] })).ok).toBe(false);
    expect(validateCreateInvoice(body({ lines: [line({ amountMinor: '100' })] })).ok).toBe(false);
    expect(validateCreateInvoice(body({ lines: [line({ amountMinor: 2 ** 60 })] })).ok).toBe(false);
  });

  it('BR-MNY-02: the tax rate is whole basis points from 0 to 10000', () => {
    expect(validateCreateInvoice(body({ lines: [line({ taxRateBp: 0 })] })).ok).toBe(true);
    expect(validateCreateInvoice(body({ lines: [line({ taxRateBp: 10_000 })] })).ok).toBe(true);
    expect(validateCreateInvoice(body({ lines: [line({ taxRateBp: 10_001 })] })).ok).toBe(false);
    expect(validateCreateInvoice(body({ lines: [line({ taxRateBp: 18.5 })] })).ok).toBe(false);
    expect(validateCreateInvoice(body({ lines: [line({ taxRateBp: -1 })] })).ok).toBe(false);
  });

  it('BIL-07: the description is 1 to 200 characters after trimming; HSN/SAC is 2 to 8 digits when given', () => {
    expect(validateCreateInvoice(body({ lines: [line({ description: '   ' })] })).ok).toBe(false);
    expect(validateCreateInvoice(body({ lines: [line({ description: 'x'.repeat(201) })] })).ok).toBe(false);
    expect(validateCreateInvoice(body({ lines: [line({ hsnSac: 'AB12' })] })).ok).toBe(false);
    expect(validateCreateInvoice(body({ lines: [line({ hsnSac: '9' })] })).ok).toBe(false);
    const noCode = validateCreateInvoice(body({ lines: [line({ hsnSac: undefined })] }));
    expect(noCode.ok).toBe(true);
    if (noCode.ok) expect(noCode.value.lines[0]?.hsnSac).toBeNull();
  });

  it('ADR-0008: the body carries no document number and an unknown field is refused', () => {
    const r = validateCreateInvoice(body({ number: 'INV/2627/000001' }));
    expect(r.ok).toBe(false);
  });

  it('validation failures name the field of the line, never a constraint', () => {
    const r = validateCreateInvoice(body({ lines: [line(), line({ amountMinor: 0 })] }));
    expect(r.ok).toBe(false);
    if (!r.ok)
      expect((r.error.details ?? []).map((d) => (d as { field?: string }).field)).toEqual(['lines[1].amountMinor']);
  });
});

const HEAD = '0196f3a0-0000-7000-8000-00000000000c';

describe('m6 ad-hoc invoice line names a charge head; the server takes the tax rate and HSN from it', () => {
  it('m6: a line with a charge head and an amount is valid; no tax rate, HSN or description is needed from the client', () => {
    const r = validateCreateInvoice(body({ lines: [{ chargeHeadId: HEAD, amountMinor: 100_000 }] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.lines).toEqual([{ chargeHeadId: HEAD, description: null, amountMinor: 100_000n }]);
  });

  it('m6: a charge head line may carry its own description (1 to 200 characters)', () => {
    const r = validateCreateInvoice(body({ lines: [{ chargeHeadId: HEAD, description: ' Water ', amountMinor: 5 }] }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.lines[0]).toMatchObject({ chargeHeadId: HEAD, description: 'Water' });
  });

  it('m6: a client tax rate or HSN on a charge head line is refused (the server owns the tax rule)', () => {
    const withRate = validateCreateInvoice(body({ lines: [{ chargeHeadId: HEAD, amountMinor: 5, taxRateBp: 1800 }] }));
    expect(withRate.ok).toBe(false);
    if (!withRate.ok)
      expect((withRate.error.details ?? []).map((d) => (d as { field?: string }).field)).toEqual([
        'lines[0].taxRateBp',
      ]);
    const withHsn = validateCreateInvoice(body({ lines: [{ chargeHeadId: HEAD, amountMinor: 5, hsnSac: '998713' }] }));
    expect(withHsn.ok).toBe(false);
  });

  it('m6: a line names a charge head or carries the legacy tax fields, never neither', () => {
    const neither = validateCreateInvoice(body({ lines: [{ description: 'Fee', amountMinor: 5 }] }));
    expect(neither.ok).toBe(false);
    const legacy = validateCreateInvoice(body({ lines: [line()] }));
    expect(legacy.ok).toBe(true);
  });

  it('m6: the charge head must be a UUID', () => {
    expect(validateCreateInvoice(body({ lines: [{ chargeHeadId: 'head-1', amountMinor: 5 }] })).ok).toBe(false);
  });
});

describe('BR-ACC-01 / BIL-10 cancel input: a reason and the version as last read', () => {
  it('BIL-10: a reason of 1 to 300 characters and a whole version are valid', () => {
    const r = validateCancelInvoice({ reason: '  Raised in error  ', version: 3 });
    expect(r).toEqual({ ok: true, value: { reason: 'Raised in error', version: 3 } });
  });

  it('BIL-10: a cancel without a reason is refused', () => {
    expect(validateCancelInvoice({ reason: '   ', version: 1 }).ok).toBe(false);
    expect(validateCancelInvoice({ reason: undefined, version: 1 }).ok).toBe(false);
  });

  it('BIL-10: a reason longer than 300 characters is refused', () => {
    expect(validateCancelInvoice({ reason: 'x'.repeat(301), version: 1 }).ok).toBe(false);
  });

  it('API-08 / CLAUDE.md section 8: the version is required and a whole number from 1', () => {
    expect(validateCancelInvoice({ reason: 'x', version: 0 }).ok).toBe(false);
    expect(validateCancelInvoice({ reason: 'x', version: 1.5 }).ok).toBe(false);
    expect(validateCancelInvoice({ reason: 'x', version: undefined }).ok).toBe(false);
  });
});
