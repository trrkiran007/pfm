import { describe, expect, it } from 'vitest';
import { escapeHtml, renderInvoiceHtml, type InvoiceDocumentView } from '@propsquare/infrastructure-receivables';
import { extractText, getDocumentProxy } from 'unpdf';
import { ChromiumPdfRenderer, type RenderObservation } from './pdf-renderer';

/** Hostile values of a charge head, a member and a unit: each must reach the PDF as literal text (BIL-07). */
const HOSTILE_TOKENS = [
  '<script>alert("x")</script>',
  '<img src=x onerror=alert(1)>',
  '</style>',
  "'quote'",
  '"dq"',
  '&amp;',
];
const HOSTILE = `${HOSTILE_TOKENS.join(' ')} plain`;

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

/** The text a reader gets from the PDF bytes, with runs of whitespace (line wraps) collapsed to one space. */
async function pdfText(pdf: Buffer): Promise<string> {
  const doc = await getDocumentProxy(new Uint8Array(pdf));
  const { text } = await extractText(doc, { mergePages: true });
  return text.replace(/\s+/g, ' ');
}

// A15 (R39): headless Chromium is slow to start under parallel load; this suite alone gets 30 s per test.
describe(
  'BIL-07 invoice PDF text escaping (production render path, JavaScript off, network blocked)',
  { timeout: 30_000 },
  () => {
    it('BIL-07: hostile charge-head, member and unit strings appear literally in the PDF text', async () => {
      const renderer = new ChromiumPdfRenderer();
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
      const text = await pdfText(out.pdf);
      for (const token of HOSTILE_TOKENS) {
        // Each token is text in the document: the markup is shown, never executed or dropped.
        expect(text).toContain(token);
      }
      // The three places (charge head, member, unit) each show the hostile value, so it appears at least three times.
      expect(text.split(HOSTILE_TOKENS[0]!).length - 1).toBeGreaterThanOrEqual(3);
      await renderer.close();
    });

    it('BIL-07: an inline script in the template leaves no trace in the production path (JavaScript off)', async () => {
      let observed: RenderObservation | undefined;
      const renderer = new ChromiumPdfRenderer({
        observe: (o) => {
          observed = o;
        },
      });
      const probe = `<!doctype html><html><body><div id="x">before</div>
      <script>document.getElementById('x').textContent = 'js-ran';</script></body></html>`;
      const out = await renderer.render(probe);
      expect(out.pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      expect(out.javaScriptEnabled).toBe(false);
      // The observation is taken in the same context, just before the PDF is printed: the script never ran.
      expect(observed).toBeDefined();
      expect(observed!.textBeforePdf).toContain('before');
      expect(observed!.textBeforePdf).not.toContain('js-ran');
      expect(await pdfText(out.pdf)).not.toContain('js-ran');
      await renderer.close();
    });

    it('BIL-07: an external image and font make no network request in the production path (0 allowed)', async () => {
      let observed: RenderObservation | undefined;
      const renderer = new ChromiumPdfRenderer({
        observe: (o) => {
          observed = o;
        },
      });
      const probe = `<!doctype html><html><body><p>x</p>
      <img src="https://example.invalid/logo.png">
      <link rel="stylesheet" href="https://example.invalid/site.css"></body></html>`;
      const out = await renderer.render(probe);
      expect(out.requests.allowed).toBe(0);
      expect(out.requests.blocked).toBeGreaterThanOrEqual(1);
      expect(observed).toBeDefined();
      expect(observed!.requests.allowed).toBe(0);
      await renderer.close();
    });
  },
);
