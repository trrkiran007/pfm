import { describe, expect, it } from 'vitest';
import { renderStatementHtml, type StatementDocumentView } from './statement-document';

/**
 * I6 slice 8 (R32 / OQ-294, BKG-12, BIL-13): the statement PDF names a released booking deposit's ledger line in words, as the
 * web statement pages say it, never by its code.
 */
const view = (types: string[]): StatementDocumentView => ({
  exportId: '0195f3a0-0000-7000-8000-0000000018e1',
  from: '2026-12-01',
  to: '2026-12-31',
  issuerName: 'Synthetic Trust',
  propertyName: 'Synthetic Meadows',
  accountLabel: 'Unit R-2',
  opening: { balanceMinor: 0, advanceMinor: 0 },
  lines: types.map((entryType, i) => ({
    seq: i + 1,
    businessDate: '2026-12-08',
    entryType,
    balanceDeltaMinor: 0,
    advanceDeltaMinor: 350000,
    runningBalanceMinor: 0,
    runningAdvanceMinor: 350000,
  })),
  closing: { balanceMinor: 0, advanceMinor: 350000 },
});

describe('OQ-294 the statement PDF names deposit_released in words', () => {
  it('OQ-294 / BKG-12: a deposit_released line reads "Deposit released", never its code', () => {
    const html = renderStatementHtml(view(['deposit_released']));
    expect(html).toContain('<td>Deposit released</td>');
    expect(html).not.toContain('deposit_released');
  });
});
