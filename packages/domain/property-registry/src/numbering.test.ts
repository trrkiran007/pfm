import { describe, expect, it } from 'vitest';
import { previewNumbering } from './numbering';

const base = {
  pattern: 'A-{floor:02}{nn}',
  tower: 'A',
  floors: [1, 2],
  positionsPerFloor: 3,
  skipFloors: [],
  skipPositions: [],
  existingCodes: [],
};

describe('PRP-12 numbering pattern preview', () => {
  it('PRP-12: renders every code for the floors and positions', () => {
    const r = previewNumbering(base);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.codes.map((c) => c.code)).toEqual(['A-0101', 'A-0102', 'A-0103', 'A-0201', 'A-0202', 'A-0203']);
    expect(r.value.count).toBe(6);
    expect(r.value.collisions).toEqual([]);
  });

  it('PRP-12: {tower}, {floor} and {n} tokens render', () => {
    const r = previewNumbering({ ...base, pattern: '{tower}{floor}-{n}', floors: [5], positionsPerFloor: 2 });
    expect(r.ok && r.value.codes.map((c) => c.code)).toEqual(['A5-1', 'A5-2']);
  });

  it('PRP-12: basement floors render with a B prefix and zero padding', () => {
    const r = previewNumbering({ ...base, pattern: 'A-{floor:02}{nn}', floors: [-2, 0], positionsPerFloor: 1 });
    expect(r.ok && r.value.codes.map((c) => c.code)).toEqual(['A-B0201', 'A-0001']);
  });

  it('PRP-12: {floor} renders the display label', () => {
    const r = previewNumbering({ ...base, pattern: '{floor}-{nn}', floors: [-1, 0, 7], positionsPerFloor: 1 });
    expect(r.ok && r.value.codes.map((c) => c.code)).toEqual(['B1-01', 'G-01', '7-01']);
  });

  it('PRP-12: skip lists remove floors and positions from the batch', () => {
    const r = previewNumbering({ ...base, floors: [1, 13, 2], skipFloors: [13], skipPositions: [2] });
    expect(r.ok && r.value.codes.map((c) => c.code)).toEqual(['A-0101', 'A-0103', 'A-0201', 'A-0203']);
  });

  it('PRP-12: codes that already exist are reported as collisions, case-insensitively, and nothing is changed', () => {
    const existing = ['a-0102', 'A-0201'];
    const r = previewNumbering({ ...base, existingCodes: existing });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.collisions.map((c) => c.code)).toEqual(['A-0102', 'A-0201']);
    expect(existing).toEqual(['a-0102', 'A-0201']);
  });

  it('PRP-12: a pattern without a position token is rejected', () => {
    expect(previewNumbering({ ...base, pattern: 'A-{floor}' }).ok).toBe(false);
  });

  it('PRP-12: unknown tokens are rejected', () => {
    expect(previewNumbering({ ...base, pattern: 'A-{foo}{nn}' }).ok).toBe(false);
  });

  it('PRP-12: {tower} needs a tower name', () => {
    expect(previewNumbering({ ...base, pattern: '{tower}{nn}', tower: '' }).ok).toBe(false);
  });

  it('PRP-12: batches are capped at 5000 codes', () => {
    const floors = Array.from({ length: 200 }, (_, i) => i + 1);
    expect(previewNumbering({ ...base, floors, positionsPerFloor: 30 }).ok).toBe(false);
  });

  it('PRP-12: a code longer than 40 characters is rejected', () => {
    expect(previewNumbering({ ...base, pattern: `${'X'.repeat(45)}{nn}`, floors: [1] }).ok).toBe(false);
  });

  it('PRP-12: the same input gives the same preview (deterministic)', () => {
    expect(previewNumbering(base)).toEqual(previewNumbering(base));
  });
});

describe('PRK-10 parking space numbering per basement level', () => {
  it('PRK-10: P-{floor}{nn} on basement -2 gives P-B201 ... P-B204', () => {
    const r = previewNumbering({
      pattern: 'P-{floor}{nn}',
      tower: '',
      floors: [-2],
      positionsPerFloor: 4,
      skipFloors: [],
      skipPositions: [],
      existingCodes: [],
    });
    expect(r.ok && r.value.codes.map((c) => c.code)).toEqual(['P-B201', 'P-B202', 'P-B203', 'P-B204']);
  });
});
