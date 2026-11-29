import type { DocumentTemplateContent } from '@propsquare/application-receivables';
import { extractText, getDocumentProxy } from 'unpdf';
import { describe, expect, it } from 'vitest';
import { ChromiumInvoicePdfRenderer, receiptDocumentView, type ReceiptDocument } from './invoice-pdf';
import { ChromiumPdfRenderer, type RenderObservation } from './pdf-renderer';
import { qrMatrix } from '../render/qr';

/**
 * I5 slice 6 (RCT-01, RCT-03, RCT-04, RCT-08, CLAUDE.md section 10): the receipt PDF on the production render path (headless
 * Chromium, JavaScript off, every request refused). Hostile values reach the PDF as literal text; the template images are
 * embedded (no request is made for them); the QR is drawn from the verification link; a cold render stays inside the 60-second
 * receipt target (RCT-01).
 */
const HOSTILE_TOKENS = ['<script>alert("x")</script>', '<img src=x onerror=alert(1)>', '</style>', "'quote'", '&amp;'];
const HOSTILE = `${HOSTILE_TOKENS.join(' ')} plain`;
const LINK = 'https://app.example.test/verify/receipts/AbCdEfGhIjKlMnOpQrSt_-';
// A 1x1 transparent PNG (synthetic).
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const document = (over: Partial<ReceiptDocument> = {}): ReceiptDocument => ({
  receiptId: '0196f4d0-5555-7aaa-8bbb-0000000000a1',
  number: 'RC/2627/000007',
  date: '2026-11-23',
  paymentDate: '2026-11-22',
  propertyName: 'Green Meadows',
  propertyAddress: ['1 Synthetic Road'],
  issuerName: 'Synthetic Maintenance Trust',
  taxRegistration: null,
  payerName: 'Asha Synthetic',
  unitLabel: 'A-101',
  collectorName: 'Front Desk One',
  modeLabel: 'Cash',
  reference: null,
  bankName: null,
  amountFigures: '₹ 1,180.00',
  amountWords: 'Rupees One Thousand One Hundred Eighty only',
  settled: [{ invoiceNumber: 'GM/2627/000003', amount: '₹ 1,180.00' }],
  settledTitle: 'Invoices settled',
  settledEmptyText: 'None (held as advance credit)',
  balanceAfter: '₹ 0.00',
  advanceAfter: null,
  watermark: null,
  cancelNote: null,
  verification: { code: 'AbCd EfGh IjKl MnOp QrSt _-', link: LINK },
  ...over,
});
const template: DocumentTemplateContent = {
  version: 1,
  footerText: 'Thank you',
  logo: { contentType: 'image/png', bytes: new Uint8Array(PNG) },
  signature: { contentType: 'image/png', bytes: new Uint8Array(PNG) },
};

async function pdfText(pdf: Uint8Array): Promise<string> {
  const doc = await getDocumentProxy(new Uint8Array(pdf));
  const { text } = await extractText(doc, { mergePages: true });
  return text.replace(/\s+/g, ' ');
}

describe('RCT-03 / RCT-08 the receipt PDF (production render path)', () => {
  it('F3: the view carries the settled heading and empty text of the document unchanged', () => {
    const v = receiptDocumentView(
      document({ settled: [], settledTitle: 'Invoices settled when issued', settledEmptyText: 'On realisation' }),
      null,
    );
    expect([v.settledTitle, v.settledEmptyText]).toEqual(['Invoices settled when issued', 'On realisation']);
  });

  it('RCT-08: the view carries the QR of the verification link and the template images as base64; no token means no QR', () => {
    const v = receiptDocumentView(document(), template);
    expect(v.qr).toEqual(qrMatrix(LINK));
    expect(v.template).toEqual({
      footerText: 'Thank you',
      logo: { contentType: 'image/png', base64: PNG.toString('base64') },
      signature: { contentType: 'image/png', base64: PNG.toString('base64') },
    });
    expect(receiptDocumentView(document({ verification: null }), null)).toMatchObject({ qr: null, template: null });
  });

  it('RCT-03 / RCT-01: hostile values print as literal text, images make no request, and a cold render is under 60 seconds', async () => {
    let observed: RenderObservation | undefined;
    const pdf = new ChromiumPdfRenderer({ observe: (o) => (observed = o) });
    const renderer = new ChromiumInvoicePdfRenderer(pdf, 'https://app.example.test');
    const started = performance.now();
    const bytes = await renderer.renderReceipt(
      document({ payerName: HOSTILE, unitLabel: HOSTILE, watermark: 'Subject to Realisation', balanceAfter: null }),
      template,
    );
    expect(performance.now() - started).toBeLessThan(60_000);
    expect(Buffer.from(bytes).subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const text = await pdfText(bytes);
    for (const token of HOSTILE_TOKENS) expect(text).toContain(token);
    for (const shown of ['RC/2627/000007', 'Subject to Realisation', 'AbCd EfGh IjKl MnOp QrSt _-', LINK, 'Thank you'])
      expect(text, shown).toContain(shown);
    // The data-URI images and the inline SVG fetch nothing; the image is embedded in the PDF.
    expect(observed?.requests).toEqual({ allowed: 0, blocked: 0 });
    expect(Buffer.from(bytes).toString('latin1')).toMatch(/\/Subtype\s*\/Image/);
    await renderer.close();
  }, 120_000);
});
