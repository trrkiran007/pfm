import { describe, expect, it } from 'vitest';
import { validateMemberImport, type MemberImportRow } from './member-import';

const row = (line: number, cells: Record<string, string>) => ({
  line,
  cells: { name: '', mobile: '', email: '', ...cells },
});
const base = { existingMobiles: new Set<string>(), existingEmails: new Set<string>(), propertyHasUnits: true };

describe('MEM-05 member CSV validation', () => {
  it('MEM-05: valid rows are returned and invalid rows are reported with their line number', () => {
    const rows = [
      row(2, {
        name: 'Asha',
        mobile: '+919812345678',
        unit_code: 'A-101',
        occupancy_type: 'owner',
        start_date: '2026-01-01',
      }),
      row(3, { name: 'Ben', mobile: '12345', unit_code: 'A-102', occupancy_type: 'owner', start_date: '2026-01-01' }),
    ];
    const r = validateMemberImport(rows, base);
    expect(r.valid.map((v) => v.line)).toEqual([2]);
    expect(r.errors).toEqual([expect.objectContaining({ line: 3, field: 'mobile' })]);
  });

  it('MEM-05: a row needs a name and at least one contact', () => {
    const r = validateMemberImport([row(2, { name: 'NoContact' }), row(3, { mobile: '+919812345678' })], base);
    expect(r.valid).toHaveLength(0);
    expect(r.errors.map((e) => e.line)).toEqual([2, 3]);
  });

  it('MEM-05: mobile numbers must be E.164 and emails must look like addresses', () => {
    const r = validateMemberImport([row(2, { name: 'A', email: 'nope' })], base);
    expect(r.errors[0]).toMatchObject({ line: 2, field: 'email' });
  });

  it('MEM-05: duplicate mobile within the file keeps the first row and rejects the second', () => {
    const r = validateMemberImport(
      [row(2, { name: 'A', mobile: '+919812345678' }), row(3, { name: 'B', mobile: '+919812345678' })],
      base,
    );
    expect(r.valid.map((v) => v.line)).toEqual([2]);
    expect(r.errors).toEqual([expect.objectContaining({ line: 3, field: 'mobile' })]);
  });

  it('MEM-05: duplicate email within the file is detected case-insensitively', () => {
    const r = validateMemberImport(
      [row(2, { name: 'A', email: 'a@x.com' }), row(3, { name: 'B', email: 'A@X.COM' })],
      base,
    );
    expect(r.errors).toEqual([expect.objectContaining({ line: 3, field: 'email' })]);
  });

  it('MEM-05: a mobile or email already held by a member of this property is a duplicate', () => {
    const r = validateMemberImport(
      [row(2, { name: 'A', mobile: '+919812345678' }), row(3, { name: 'B', email: 'taken@x.com' })],
      { ...base, existingMobiles: new Set(['+919812345678']), existingEmails: new Set(['taken@x.com']) },
    );
    expect(r.valid).toHaveLength(0);
    expect(r.errors.map((e) => e.line)).toEqual([2, 3]);
  });

  it('MEM-05: occupancy type must be valid when a unit is given, and dates must be real dates', () => {
    const r = validateMemberImport(
      [
        row(2, {
          name: 'A',
          mobile: '+919812345670',
          unit_code: 'A-1',
          occupancy_type: 'guest',
          start_date: '2026-01-01',
        }),
        row(3, {
          name: 'B',
          mobile: '+919812345671',
          unit_code: 'A-2',
          occupancy_type: 'owner',
          start_date: '2026-02-30',
        }),
      ],
      base,
    );
    expect(r.errors.map((e) => [e.line, e.field])).toEqual([
      [2, 'occupancy_type'],
      [3, 'start_date'],
    ]);
  });

  it('MEM-05: two primaries for one unit with overlapping periods in the file: the second is rejected', () => {
    const common = { unit_code: 'A-1', occupancy_type: 'owner', start_date: '2026-01-01', primary: 'yes' };
    const r = validateMemberImport(
      [
        row(2, { name: 'A', mobile: '+919812345670', ...common }),
        row(3, { name: 'B', mobile: '+919812345671', ...common }),
      ],
      base,
    );
    expect(r.errors).toEqual([expect.objectContaining({ line: 3, field: 'primary' })]);
  });

  it('MEM-05: the primary flag accepts yes/no and blank (no), anything else is an error', () => {
    const r = validateMemberImport(
      [
        row(2, {
          name: 'A',
          mobile: '+919812345670',
          unit_code: 'A-1',
          occupancy_type: 'owner',
          start_date: '2026-01-01',
          primary: 'maybe',
        }),
      ],
      base,
    );
    expect(r.errors[0]).toMatchObject({ line: 2, field: 'primary' });
  });

  it('MEM-04: without units, member_no is required and must be unique within the file', () => {
    const r = validateMemberImport(
      [
        row(2, { name: 'A', mobile: '+919812345670', member_no: 'CH-1' }),
        row(3, { name: 'B', mobile: '+919812345671', member_no: 'CH-1' }),
        row(4, { name: 'C', mobile: '+919812345672' }),
      ],
      { ...base, propertyHasUnits: false },
    );
    expect(r.valid.map((v) => v.line)).toEqual([2]);
    expect(r.errors.map((e) => [e.line, e.field])).toEqual([
      [3, 'member_no'],
      [4, 'member_no'],
    ]);
  });

  it('MEM-05: an empty file yields nothing to load and nothing to report', () => {
    expect(validateMemberImport([], base)).toEqual({ valid: [], errors: [] });
  });

  it('MEM-05: valid rows carry normalised contact values for insert', () => {
    const r = validateMemberImport(
      [row(2, { name: '  Asha ', mobile: '+91 98123 45678', email: ' ASHA@X.COM ' })],
      base,
    );
    const v: MemberImportRow | undefined = r.valid[0];
    expect(v).toMatchObject({
      name: 'Asha',
      mobile: '+919812345678',
      email: 'asha@x.com',
      unitCode: null,
      occupancy: null,
    });
  });
});
