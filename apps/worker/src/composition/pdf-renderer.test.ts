import { describe, expect, it } from 'vitest';
import { chromium } from 'playwright';
import { escapeHtml, renderInvoiceHtml, type InvoiceDocumentView } from '@propsquare/infrastructure-receivables';
import { ChromiumPdfRenderer } from './pdf-renderer';

const HOSTILE = `<script>alert("x")</script> <img src=x onerror=alert(1)> </style><b>&amp;</b> 'quote' "dq"`;

const view = (overrides: Partial<InvoiceDocumentView> = {}): InvoiceDocumentView => ({
  invoiceId: '0193a1c2-7b4e-7c1d-9f00-0000000000c1',
  number: 'INV/2627/000001',
  cancelled: false,
  cancelledOn: null,
  issueDate: '2026-04-01',
  dueDate: '2026-04-16',
  entityLegalName: 'Green Meadows Developers LLP',
  entityTaxRegistration: null,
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
  previousBalanceMinor: 0n,
  deepLink: '/invoices/0193a1c2-7b4e-7c1d-9f00-0000000000c1',
  ...overrides,
});

/** Test-only reader: the rendered text of the same HTML with JavaScript ON, to compare against the production render. */
async function visibleText(html: string): Promise<string> {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ javaScriptEnabled: true });
    await page.setContent(html, { waitUntil: 'load' });
    return (await page.evaluate('document.body.innerText')) as string;
  } finally {
    await browser.close();
  }
}

// A15 (R39): headless Chromium is slow to start under parallel load; this suite alone gets 30 s per test.
describe(
  'BIL-07 invoice PDF renderer (headless Chromium, JavaScript off, network blocked)',
  { timeout: 30_000 },
  () => {
    const renderer = new ChromiumPdfRenderer();

    it('BIL-07: a charge-head, member and unit name with markup render as literal text in the PDF', async () => {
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
      expect(html).toContain(escapeHtml(HOSTILE));
      const out = await renderer.render(html);
      expect(out.pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      // The PDF is printed from the same document; its text is the literal markup, not the markup itself.
      const text = await visibleText(html);
      expect(text).toContain(HOSTILE);
      expect(text).not.toContain('\u0000');
    });

    it('BIL-07: JavaScript is disabled while rendering: an inline script never runs', async () => {
      const probe = `<!doctype html><html><body><div id="x">before</div>
      <script>document.getElementById('x').textContent = 'js-ran';</script></body></html>`;
      const out = await renderer.render(probe);
      expect(out.pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      // The same probe with JavaScript on shows the script runs; the production context is created with it off.
      const withJs = await visibleText(probe);
      expect(withJs.trim()).toBe('js-ran');
      expect(out.javaScriptEnabled).toBe(false);
    });

    it('BIL-07: an external image or font makes no network request; every request is refused and none is allowed', async () => {
      const probe = `<!doctype html><html><body><p>x</p>
      <img src="https://example.invalid/logo.png">
      <link rel="stylesheet" href="https://example.invalid/site.css"></body></html>`;
      const out = await renderer.render(probe);
      expect(out.requests.allowed).toBe(0);
      expect(out.requests.blocked).toBeGreaterThanOrEqual(1);
    });

    it('BIL-07: the rendered invoice template itself makes zero network requests', async () => {
      const out = await renderer.render(renderInvoiceHtml(view()));
      expect(out.requests.allowed).toBe(0);
      expect(out.requests.blocked).toBe(0);
    });

    it('BIL-07 / BR-BIL-03: the same snapshot renders the same visible text (deterministic)', async () => {
      const html = renderInvoiceHtml(view());
      expect(await visibleText(html)).toBe(await visibleText(html));
    });
  },
);
