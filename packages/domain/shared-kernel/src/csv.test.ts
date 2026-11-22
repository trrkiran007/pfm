import { describe, expect, it } from 'vitest';
import { csvCell, parseCsv, renderCsv } from './csv';

describe('PRP-04 CSV parsing (RFC 4180)', () => {
  it('PRP-04: parses quoted commas, escaped quotes and embedded newlines', () => {
    const r = parseCsv('code,name\r\n"A-101","Flat, ""east"""\r\n"A-102","line1\nline2"\r\n');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.headers).toEqual(['code', 'name']);
    expect(r.value.rows.map((x) => x.cells)).toEqual([
      { code: 'A-101', name: 'Flat, "east"' },
      { code: 'A-102', name: 'line1\nline2' },
    ]);
    expect(r.value.rows[0]?.line).toBe(2);
  });

  it('PRP-04: strips a UTF-8 byte order mark and skips blank lines', () => {
    const r = parseCsv('﻿code\n\nA-1\n\n');
    expect(r.ok && r.value.rows.map((x) => x.cells.code)).toEqual(['A-1']);
  });

  it('PRP-04: an unterminated quoted field is a validation failure', () => {
    const r = parseCsv('code\n"A-1');
    expect(r.ok).toBe(false);
  });

  it('PRP-04: an empty file has no header and is rejected', () => {
    expect(parseCsv('').ok).toBe(false);
  });

  it('PRP-04: missing cells default to empty strings', () => {
    const r = parseCsv('code,area\nA-1\n');
    expect(r.ok && r.value.rows[0]?.cells).toEqual({ code: 'A-1', area: '' });
  });
});

describe('PRP-04 formula-injection-safe output', () => {
  it('PRP-04: spreadsheet formulas are neutralised with a leading apostrophe', () => {
    expect(csvCell('=1+1')).toBe(`'=1+1`);
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('+1')).toBe(`'+1`);
    expect(csvCell('-5')).toBe(`'-5`);
    expect(csvCell('@SUM')).toBe(`'@SUM`);
  });

  it('PRP-04: ordinary text is written unchanged and quoted only when needed', () => {
    expect(csvCell('Flat 101')).toBe('Flat 101');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
  });

  it('PRP-04: the template renders the header and an example row', () => {
    expect(renderCsv(['code', 'unitType'], [['A-101', 'Flat']])).toBe('code,unitType\r\nA-101,Flat\r\n');
  });
});
