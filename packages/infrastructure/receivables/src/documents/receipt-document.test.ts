import { describe, expect, it } from 'vitest';
import { escapeHtml, renderInvoiceHtml, type InvoiceDocumentView } from './invoice-document';
import { renderReceiptHtml, type DocumentTemplateView, type ReceiptDocumentView } from './receipt-document';

/**
 * I5 slice 6 (RCT-03, RCT-04, RCT-06, RCT-08, BR-PAY-05, OQ-100, OQ-104): the receipt HTML the worker prints, and the
 * template block shared with invoices. Pure: every value is escaped; images are embedded as data URIs of the stored bytes (PNG
 * or JPEG only); the QR is drawn as inline SVG from the matrix the worker computed; nothing is fetched.
 */
const HOSTILE = `<script>alert("x")</script> <img src=x onerror=alert(1)> </style><b>&amp;</b> 'quote' "dq"`;
const TOKEN_LINK = 'https://app.example.test/verify/receipts#AQAbCdEfGhIjKlMnOpQrSt_-AbCdEfGhIjKlMnOpQrSt';

const view = (over: Partial<ReceiptDocumentView> = {}): ReceiptDocumentView => ({
  receiptId: '0196f4d0-5555-7aaa-8bbb-0000000000a1',
  number: 'RC/2627/000007',
  date: '2026-11-23',
  paymentDate: '2026-11-22',
  propertyName: 'Green Meadows',
  propertyAddress: ['1 Synthetic Road', 'Hyderabad 500001'],
  issuerName: 'Synthetic Maintenance Trust',
  taxRegistration: '36SYNTH0002Q1Z5',
  payerName: 'Asha Synthetic',
  unitLabel: 'A-101',
  collectorName: 'Front Desk One',
  modeLabel: 'UPI',
  reference: '••••7766',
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
  verification: { code: 'AbCd EfGh IjKl MnOp QrSt _-', link: TOKEN_LINK },
  qr: ['1110', '1010', '0111', '1001'],
  template: null,
  ...over,
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
const template = (over: Partial<DocumentTemplateView> = {}): DocumentTemplateView => ({
  footerText: 'Thank you.\nThis is a computer-generated receipt.',
  logo: { contentType: 'image/png', base64: PNG },
  signature: { contentType: 'image/jpeg', base64: Buffer.from([0xff, 0xd8]).toString('base64') },
  ...over,
});

describe('RCT-03 receipt HTML', () => {
  it('RCT-03: every field of the receipt is printed: property, address, tax number, payer, unit, dates, amount in figures and words, mode and reference, invoices settled, balance after, collector, number', () => {
    const html = renderReceiptHtml(view());
    for (const text of [
      'Green Meadows',
      '1 Synthetic Road',
      'Hyderabad 500001',
      'Synthetic Maintenance Trust',
      '36SYNTH0002Q1Z5',
      'Asha Synthetic',
      'A-101',
      '2026-11-23',
      '2026-11-22',
      '₹ 1,180.00',
      'Rupees One Thousand One Hundred Eighty only',
      'UPI',
      '••••7766',
      'GM/2627/000003',
      '₹ 0.00',
      'Front Desk One',
      'RC/2627/000007',
    ])
      expect(html, text).toContain(text);
  });

  it('BR-PAY-05 / RCT-06: the watermark is printed for a provisional or cancelled receipt with the cancellation note; none when issued', () => {
    expect(renderReceiptHtml(view())).not.toMatch(/Subject to Realisation|class="watermark"/);
    expect(renderReceiptHtml(view({ watermark: 'Subject to Realisation', balanceAfter: null }))).toContain(
      'Subject to Realisation',
    );
    const cancelled = renderReceiptHtml(
      view({ watermark: 'Cancelled', cancelNote: 'Cancelled on 2026-11-25: the payment was reversed' }),
    );
    expect(cancelled).toContain('class="watermark"');
    expect(cancelled).toContain('Cancelled on 2026-11-25: the payment was reversed');
    expect(cancelled).toContain('RC/2627/000007');
  });

  it('F3 / RCT-06: a cancelled receipt prints what it settled when issued, under its heading, next to the cancel note', () => {
    const html = renderReceiptHtml(
      view({
        watermark: 'Cancelled',
        cancelNote: 'Cancelled on 2026-11-25: the payment was reversed',
        settledTitle: 'Invoices settled when issued',
      }),
    );
    expect(html).toContain('<h2>Invoices settled when issued</h2>');
    expect(html).toContain('GM/2627/000003');
    const section = html.slice(html.indexOf('<h2>Invoices settled when issued</h2>'));
    expect(section.indexOf('Cancelled on 2026-11-25: the payment was reversed')).toBeGreaterThan(-1);
    expect(section.indexOf('Cancelled on 2026-11-25')).toBeLessThan(section.indexOf('</section>'));
  });

  it('F3 / BR-PAY-05: a provisional receipt with nothing settled prints "On realisation", never advance credit', () => {
    const html = renderReceiptHtml(
      view({
        watermark: 'Subject to Realisation',
        settled: [],
        settledEmptyText: 'On realisation',
        balanceAfter: null,
      }),
    );
    expect(html).toContain('<p>On realisation</p>');
    expect(html).not.toContain('advance credit');
    expect(renderReceiptHtml(view({ settled: [] }))).toContain('None (held as advance credit)');
  });

  it('RCT-08: the verification code and link are printed with the QR as inline SVG (one dark module per 1); no link without a token', () => {
    const html = renderReceiptHtml(view());
    expect(html).toContain('AbCd EfGh IjKl MnOp QrSt _-');
    expect(html).toContain(TOKEN_LINK);
    expect(html).toContain('<svg');
    const dark = view()
      .qr!.join('')
      .split('')
      .filter((c) => c === '1').length;
    expect(html.match(/<rect class="m"/g)?.length).toBe(dark);
    const none = renderReceiptHtml(view({ verification: null, qr: null }));
    expect(none).not.toContain('<svg');
    expect(none).not.toMatch(/verify\/receipts/);
    expect(none).toContain('Verification is not available for this receipt');
  });

  it('RCT-03: hostile values are printed as text, never markup (every value escaped)', () => {
    const html = renderReceiptHtml(
      view({
        payerName: HOSTILE,
        unitLabel: HOSTILE,
        propertyName: HOSTILE,
        collectorName: HOSTILE,
        template: template({ footerText: HOSTILE }),
      }),
    );
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('</style><b>');
    expect(html).toContain(escapeHtml(HOSTILE));
  });

  it('RCT-03: the document fetches nothing: no script, stylesheet link, iframe, import or url(); images are data URIs only', () => {
    const html = renderReceiptHtml(view({ template: template() }));
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<link/i);
    expect(html).not.toMatch(/<iframe/i);
    expect(html).not.toMatch(/@import/i);
    expect(html).not.toMatch(/url\(/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    const srcs = [...html.matchAll(/src="([^"]*)"/g)].map((m) => m[1]!);
    expect(srcs).toEqual([`data:image/png;base64,${PNG}`, expect.stringMatching(/^data:image\/jpeg;base64,/)]);
    // The one link is the public verification page of the token.
    expect([...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1])).toEqual([TOKEN_LINK]);
  });

  it('RCT-04: the template prints its logo, signature and footer text (line breaks kept); no template prints none', () => {
    const html = renderReceiptHtml(view({ template: template() }));
    expect(html).toContain('alt="Logo"');
    expect(html).toContain('alt="Signature"');
    expect(html).toContain('Thank you.<br>This is a computer-generated receipt.');
    const plain = renderReceiptHtml(view({ template: null }));
    expect(plain).not.toMatch(/<img/i);
  });

  it('RCT-03: the same view renders the same document (deterministic)', () => {
    expect(renderReceiptHtml(view({ template: template() }))).toBe(renderReceiptHtml(view({ template: template() })));
  });
});

describe('RCT-04 / OQ-100 invoice HTML with the template', () => {
  const invoice = (over: Partial<InvoiceDocumentView> = {}): InvoiceDocumentView => ({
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
    lines: [],
    subtotalMinor: 0n,
    taxMinor: 0n,
    roundOffMinor: 0n,
    totalMinor: 0n,
    previousBalanceMinor: 0n,
    deepLink: '/invoices/0193a1c2-7b4e-7c1d-9f00-0000000000c1',
    ...over,
  });

  it('RCT-04: an invoice with a template prints its logo, signature and footer; one without prints exactly as before', () => {
    const html = renderInvoiceHtml(invoice({ template: template({ footerText: HOSTILE }) }));
    expect(html).toContain(`data:image/png;base64,${PNG}`);
    expect(html).toContain('alt="Signature"');
    expect(html).toContain(escapeHtml(HOSTILE));
    expect(html).not.toContain('<script');
    expect(renderInvoiceHtml(invoice({ template: null }))).toBe(renderInvoiceHtml(invoice()));
  });
});
