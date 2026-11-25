import { describe, expect, it } from 'vitest';
import { escapeHtml, renderInvoiceHtml, type InvoiceDocumentView } from './invoice-document';

const HOSTILE = `<script>alert("x")</script> <img src=x onerror=alert(1)> </style><b>&amp;</b> 'quote' "dq"`;

function view(overrides: Partial<InvoiceDocumentView> = {}): InvoiceDocumentView {
  return {
    invoiceId: '0193a1c2-7b4e-7c1d-9f00-0000000000c1',
    number: 'INV/2627/000001',
    cancelledOn: null,
    issueDate: '2026-04-01',
    dueDate: '2026-04-16',
    entityLegalName: 'Green Meadows Developers LLP',
    entityTaxRegistration: '29ABCDE1234F1Z5',
    billToName: 'Asha Rao',
    unitLabel: 'Tower A / 101',
    lines: [
      {
        kind: 'charge',
        description: 'Maintenance',
        hsnSac: '998313',
        taxRateBp: 1800n,
        amountMinor: 100_000n,
        taxMinor: 18_000n,
        cgstMinor: 9_000n,
        sgstMinor: 9_000n,
      },
    ],
    subtotalMinor: 100_000n,
    taxMinor: 18_000n,
    roundOffMinor: 0n,
    totalMinor: 118_000n,
    previousBalanceMinor: 5_000n,
    deepLink: '/invoices/0193a1c2-7b4e-7c1d-9f00-0000000000c1',
    ...overrides,
  };
}

describe('BIL-07 invoice document: escaping and template (Chromium renders what this builds)', () => {
  it('O1 (OQ-93): the template prints no settlement status; a cancelled invoice carries the CANCELLED watermark and its date', () => {
    const posted = renderInvoiceHtml(view());
    expect(posted).not.toMatch(/Status/);
    expect(posted).not.toContain('CANCELLED');
    const cancelled = renderInvoiceHtml(view({ cancelledOn: '2026-12-01' }));
    expect(cancelled).toContain('CANCELLED');
    expect(cancelled).toContain('2026-12-01');
    expect(cancelled).not.toMatch(/Status/);
  });

  it('C1 (fix 3, BIL-07, OQ-93): the CANCELLED mark follows cancelled_at; the date line appears only when a date is stored', () => {
    const markOnly = renderInvoiceHtml(view({ cancelled: true, cancelledOn: null }));
    expect(markOnly).toContain('CANCELLED');
    expect(markOnly).not.toContain('Cancelled on');
    const dated = renderInvoiceHtml(view({ cancelled: true, cancelledOn: '2026-12-01' }));
    expect(dated).toContain('CANCELLED');
    expect(dated).toContain('Cancelled on 2026-12-01');
    const posted = renderInvoiceHtml(view({ cancelled: false, cancelledOn: null }));
    expect(posted).not.toContain('CANCELLED');
    expect(posted).not.toContain('Cancelled on');
  });

  it('BIL-07: escapeHtml escapes the five markup characters, once, in one function', () => {
    expect(escapeHtml(`<>&"'`)).toBe('&lt;&gt;&amp;&quot;&#39;');
    expect(escapeHtml('&amp;')).toBe('&amp;amp;');
    expect(escapeHtml('plain 12.00')).toBe('plain 12.00');
  });

  it('BIL-07: a charge-head name, member name and unit label with markup render as text, never as markup', () => {
    const html = renderInvoiceHtml(
      view({
        billToName: HOSTILE,
        unitLabel: HOSTILE,
        lines: [
          {
            kind: 'charge',
            description: HOSTILE,
            hsnSac: null,
            taxRateBp: 0n,
            amountMinor: 100n,
            taxMinor: 0n,
            cgstMinor: 0n,
            sgstMinor: 0n,
          },
        ],
      }),
    );
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('</style><b>');
    expect(html).toContain(escapeHtml(HOSTILE));
    expect(html).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
    expect(html).toContain('&lt;/style&gt;&lt;b&gt;&amp;amp;&lt;/b&gt;');
  });

  it('BIL-07: the document has no external reference (no script, link, image, font, import or url())', () => {
    const html = renderInvoiceHtml(view());
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<link/i);
    expect(html).not.toMatch(/<img/i);
    expect(html).not.toMatch(/<iframe/i);
    expect(html).not.toMatch(/@import/i);
    expect(html).not.toMatch(/url\(/i);
    expect(html).not.toMatch(/https?:\/\//i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
  });

  it('BIL-07: the bill-to contact and the number of the account never appear; numbers are display only', () => {
    const html = renderInvoiceHtml(view());
    expect(html).toContain('INV/2627/000001');
    expect(html).not.toMatch(/@/);
    expect(html).not.toMatch(/\b\d{10}\b/);
  });

  it('BIL-07: the tax breakdown shows CGST and SGST, round-off and the previous balance apart from the total', () => {
    const html = renderInvoiceHtml(view({ roundOffMinor: -20n, totalMinor: 117_980n }));
    expect(html).toContain('CGST');
    expect(html).toContain('SGST');
    expect(html).toContain('Round-off');
    expect(html).toContain('Previous balance');
    expect(html).toContain('1,179.80');
    expect(html).toContain('-0.20');
  });

  it('BIL-07 / OQ-77: the signed-in deep link is the invoice UUID path, and nothing else is a link', () => {
    const html = renderInvoiceHtml(view());
    const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    expect(hrefs).toEqual(['/invoices/0193a1c2-7b4e-7c1d-9f00-0000000000c1']);
  });

  it('BIL-07: the same snapshot renders the same document (deterministic)', () => {
    expect(renderInvoiceHtml(view())).toBe(renderInvoiceHtml(view()));
  });

  it('BIL-07 / BR-BIL-03: a vacant unit with no bill-to person renders without a name', () => {
    const html = renderInvoiceHtml(view({ billToName: null }));
    expect(html).toContain('Bill to');
    expect(html).not.toContain('null');
    expect(html).not.toContain('undefined');
  });
});
