import { describe, expect, it } from 'vitest';
import { renderStatementHtml, type StatementDocumentView } from './statement-document';

const view: StatementDocumentView = {
  exportId: '0193a1c2-7b4e-7c1d-9f00-0000000000d1',
  from: '2026-04-01',
  to: '2026-04-30',
  issuerName: 'Green Meadows Developers LLP',
  propertyName: 'Green Meadows',
  accountLabel: 'Unit A-101',
  opening: { balanceMinor: 0, advanceMinor: 500 },
  lines: [
    {
      seq: 1,
      businessDate: '2026-04-02',
      entryType: 'invoice_posted',
      balanceDeltaMinor: 118000,
      advanceDeltaMinor: 0,
      runningBalanceMinor: 118000,
      runningAdvanceMinor: 500,
    },
  ],
  closing: { balanceMinor: 118000, advanceMinor: 500 },
};

describe('BIL-13 statement document (the export PDF, escaped, no external reference)', () => {
  it('BIL-13: the statement shows the period, the opening, each line with its running balance, and the closing, in rupees', () => {
    const html = renderStatementHtml(view);
    expect(html).toContain('2026-04-01');
    expect(html).toContain('2026-04-30');
    expect(html).toContain('2026-04-02');
    expect(html).toContain('1,180.00');
    expect(html).toContain('5.00');
  });

  it('m13 (fix 3, BIL-13): the statement names its issuer, its property and its account, escaped as text', () => {
    const html = renderStatementHtml({
      ...view,
      issuerName: 'Green <Meadows> LLP',
      propertyName: 'Green Meadows & Co',
      accountLabel: 'Unit A-101',
    });
    expect(html).toContain('Green &lt;Meadows&gt; LLP');
    expect(html).toContain('Green Meadows &amp; Co');
    expect(html).toContain('Unit A-101');
  });

  it('BIL-13 / BIL-07: a statement holds no script, link, image, font, import or url() reference', () => {
    const html = renderStatementHtml(view);
    expect(html).not.toMatch(/<script|<link|<img|<iframe|src=|href=|url\(|@import/i);
  });
});
