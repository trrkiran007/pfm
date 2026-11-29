import { describe, expect, it } from 'vitest';
import { RazorpaySettlementReportParser } from './settlement-report';

/**
 * I5 slice 9 fix (PAY-11, coordinator default C4, 2026-11-29; contract-tester D4): the parser stops after MAX + 1 non-empty data
 * rows when given a bound; a duplicate header column, a row with more cells than the header and text after a closing quote are
 * refused naming the physical line of the file (newlines inside a quoted cell counted); a trailing all-empty row (a spreadsheet's
 * row of commas) is skipped. Line numbers of the lines are physical too. Synthetic rows only; a refusal never echoes content.
 */
const parser = new RazorpaySettlementReportParser();
const bytes = (text: string) => new TextEncoder().encode(text);
const H = 'entity_id,type,amount,fee,tax';
const refusal = (text: string) => {
  const r = parser.parse(bytes(text));
  expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
  if (r.ok) return '';
  const detail = (r.error.details ?? [])[0] as { field: string; message: string };
  expect(detail.field).toBe('file');
  expect(JSON.stringify(r.error)).not.toMatch(/SYNTH|999|HIDDEN/);
  return detail.message;
};

describe('PAY-11 C4 the parser bounds and refusals', () => {
  it('C4: given a bound the parser stops after bound + 1 non-empty data rows (the caller refuses more than the bound)', () => {
    const rows = [H, ...Array.from({ length: 50 }, (_, i) => `pay_SYNTH${String(i).padStart(8, '0')},payment,100,0,0`)];
    const r = parser.parse(bytes(rows.join('\n')), 10);
    expect(r.ok && r.value.lines.length).toBe(11);
    const all = parser.parse(bytes(rows.join('\n')));
    expect(all.ok && all.value.lines.length).toBe(50);
    // Blank rows do not count towards the bound.
    const spaced = [H, '', 'pay_SYNTH00000001,payment,1,0,0', ',,,,', '', 'pay_SYNTH00000002,payment,1,0,0'].join('\n');
    const s = parser.parse(bytes(spaced), 1);
    expect(s.ok && s.value.lines.map((l) => l.gatewayPaymentId)).toEqual(['pay_SYNTH00000001', 'pay_SYNTH00000002']);
  });

  it('C4: a duplicate header column is refused on line 1', () => {
    expect(refusal(`entity_id,type,amount,fee,tax,amount\npay_SYNTH00000001,payment,100,0,0,999`)).toBe(
      'line 1: the header names the column amount more than once',
    );
  });

  it('C4: a row with more cells than the header is refused naming its physical line', () => {
    expect(refusal(`${H}\npay_SYNTH00000001,payment,100,0,0\npay_SYNTH00000002,payment,100,0,0,HIDDEN`)).toBe(
      'line 3: the row has more cells than the header',
    );
  });

  it('C4: text after a closing quote is refused naming its physical line', () => {
    expect(refusal(`${H}\n"pay_SYNTH00000001"x,payment,100,0,0`)).toBe('line 2: a quoted cell is followed by text');
  });

  it('C4: line numbers are physical: newlines inside a quoted cell count', () => {
    const text = `${H},notes\npay_SYNTH00000001,payment,100,0,0,"a\nb\nc"\npay_SYNTH00000002,payment,200,0,0,ok\n`;
    const r = parser.parse(bytes(text));
    expect(r.ok && r.value.lines.map((l) => l.lineNo)).toEqual([2, 5]);
    expect(refusal(`${H},notes\npay_SYNTH00000001,payment,100,0,0,"a\nb"\npay_SYNTH00000002,payment,1.5,0,0,ok`)).toBe(
      'line 4: amount must be a whole number of paise within 2^53-1 (not rupees)',
    );
  });

  it('C4: a trailing all-empty row (commas only, or blanks) is skipped; a row of only blanks in the middle too', () => {
    const r = parser.parse(bytes(`${H}\npay_SYNTH00000001,payment,100,0,0\n , , ,,\n,,,,\n`));
    expect(r.ok && r.value.lines.map((l) => l.lineNo)).toEqual([2]);
  });
});
