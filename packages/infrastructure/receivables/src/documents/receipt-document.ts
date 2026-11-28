import { escapeHtml, templateFooterHtml, templateHeaderHtml, type DocumentTemplateView } from './document-html';

export type { DocumentTemplateImageView, DocumentTemplateView } from './document-html';
export { templateFooterHtml, templateHeaderHtml } from './document-html';

/**
 * I5 slice 6 (RCT-03, RCT-04, RCT-06, RCT-08, BR-PAY-05, OQ-100, OQ-104): the HTML of one receipt that the worker's renderer
 * turns into a PDF (ADR-0003, OQ-79). Pure: it reads only the view it is given. Every value passes through `escapeHtml`. The
 * template images are embedded as data URIs of their stored bytes (PNG or JPEG only) and the QR is inline SVG drawn from the
 * matrix the worker computed, so Chromium with JavaScript off and every request refused renders it unchanged.
 */

/** What one receipt prints (the domain's ReceiptDocument) plus the QR matrix and the template. */
export interface ReceiptDocumentView {
  readonly receiptId: string;
  readonly number: string;
  readonly date: string;
  readonly paymentDate: string;
  readonly propertyName: string;
  readonly propertyAddress: readonly string[];
  readonly issuerName: string;
  readonly taxRegistration: string | null;
  readonly payerName: string | null;
  readonly unitLabel: string | null;
  readonly collectorName: string;
  readonly modeLabel: string;
  readonly reference: string | null;
  readonly bankName: string | null;
  readonly amountFigures: string;
  readonly amountWords: string;
  readonly settled: readonly { readonly invoiceNumber: string; readonly amount: string }[];
  /** F3: the heading of the settled list and the text printed when it is empty (from the domain document). */
  readonly settledTitle: string;
  readonly settledEmptyText: string;
  readonly balanceAfter: string | null;
  readonly advanceAfter: string | null;
  readonly watermark: 'Subject to Realisation' | 'Cancelled' | null;
  /** I5 slice 9 (RCT-07): "Duplicate" on a re-print or a re-send; absent on the original. */
  readonly duplicateMark?: string;
  /** I5 slice 9 (PAY-09, OQ-08): the payer-borne convenience fee and the total paid with it; absent with no fee. */
  readonly convenienceFee?: string;
  readonly totalPaid?: string;
  readonly cancelNote: string | null;
  readonly verification: { readonly code: string; readonly link: string } | null;
  /** RCT-08: the QR of the verification link, one string of '0' and '1' per row (dark = '1'); null without a token. */
  readonly qr: readonly string[] | null;
  readonly template: DocumentTemplateView | null;
}

/** RCT-08: the QR as inline SVG, one rect per dark module, with the four-module quiet zone. */
function qrSvg(rows: readonly string[]): string {
  const size = rows.length;
  const rects: string[] = [];
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x += 1)
      if (row[x] === '1') rects.push(`<rect class="m" x="${x + 4}" y="${y + 4}" width="1" height="1"/>`);
  });
  const box = size + 8;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${box} ${box}" width="120" height="120" shape-rendering="crispEdges"><rect x="0" y="0" width="${box}" height="${box}" fill="#fff"/><g fill="#000">${rects.join('')}</g></svg>`;
}

const STYLE = `
  body { font-family: "Helvetica", "Arial", sans-serif; color: #111; margin: 0; padding: 24px; font-size: 12px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  h2 { font-size: 13px; margin: 14px 0 4px; }
  header, section { margin-bottom: 10px; }
  table { width: 100%; border-collapse: collapse; margin-top: 8px; }
  th, td { border-bottom: 1px solid #ccc; padding: 4px 6px; text-align: left; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  .logo { max-height: 60px; max-width: 200px; }
  .signature { max-height: 50px; max-width: 180px; }
  .amount { font-size: 16px; font-weight: bold; }
  .verify { display: flex; gap: 12px; align-items: center; margin-top: 12px; }
  .watermark { position: fixed; top: 38%; left: 6%; font-size: 72px; font-weight: 700; color: rgba(190,0,0,0.22); transform: rotate(-30deg); }
  .footer-text { margin-top: 12px; color: #444; }
  .duplicate { position: fixed; top: 12px; right: 24px; font-size: 18px; font-weight: 700; letter-spacing: 2px; border: 2px solid #333; padding: 2px 10px; text-transform: uppercase; }
`;

/** RCT-03 / RCT-06 / RCT-08: the HTML document of one receipt. No contact detail or bank account is ever printed. */
export function renderReceiptHtml(v: ReceiptDocumentView): string {
  const e = escapeHtml;
  const settled = v.settled
    .map((s) => `<tr><td>${e(s.invoiceNumber)}</td><td class="num">${e(s.amount)}</td></tr>`)
    .join('\n');
  const verification =
    v.verification === null
      ? '<p>Verification is not available for this receipt.</p>'
      : `<div class="verify">${v.qr ? qrSvg(v.qr) : ''}<div><p>Verify this receipt at</p><p><a href="${e(v.verification.link)}">${e(v.verification.link)}</a></p><p>Verification code ${e(v.verification.code)}</p></div></div>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Receipt ${e(v.number)}</title>
<style>${STYLE}</style>
</head>
<body>
${v.watermark ? `<div class="watermark">${e(v.watermark)}</div>` : ''}
${v.duplicateMark ? `<div class="duplicate">${e(v.duplicateMark)}</div>\n` : ''}<header>
  ${templateHeaderHtml(v.template)}
  <h1>Receipt</h1>
  <p>Receipt ${e(v.number)} &middot; Date ${e(v.date)}</p>
  ${v.cancelNote ? `<p class="cancel-note">${e(v.cancelNote)}</p>` : ''}
  <p>${e(v.propertyName)}</p>
  ${v.propertyAddress.map((line) => `<p>${e(line)}</p>`).join('')}
  <p>Issued by ${e(v.issuerName)}${v.taxRegistration ? ` &middot; GST ${e(v.taxRegistration)}` : ''}</p>
</header>
<section>
  <h2>Received from</h2>
  <p>${v.payerName === null ? '&mdash;' : e(v.payerName)}</p>
  ${v.unitLabel === null ? '' : `<p>Unit ${e(v.unitLabel)}</p>`}
</section>
<section>
  <p class="amount">${e(v.amountFigures)}</p>
  <p>${e(v.amountWords)}</p>
${v.convenienceFee && v.totalPaid ? `  <p class="fee">Convenience fee ${e(v.convenienceFee)} &middot; Total paid ${e(v.totalPaid)}</p>\n` : ''}  <p>Payment date ${e(v.paymentDate)} &middot; Mode ${e(v.modeLabel)}${v.reference ? ` &middot; Reference ${e(v.reference)}` : ''}${v.bankName ? ` &middot; Bank ${e(v.bankName)}` : ''}</p>
</section>
<section>
  <h2>${e(v.settledTitle)}</h2>
  ${v.settled.length === 0 ? `<p>${e(v.settledEmptyText)}</p>` : `<table><thead><tr><th>Invoice</th><th class="num">Amount</th></tr></thead><tbody>\n${settled}\n</tbody></table>`}
  ${v.cancelNote ? `<p>${e(v.cancelNote)}</p>` : ''}
  ${v.balanceAfter === null ? '<p>Balance after payment: on realisation</p>' : `<p>Balance after payment ${e(v.balanceAfter)}</p>`}
  ${v.advanceAfter === null ? '' : `<p>Advance credit ${e(v.advanceAfter)}</p>`}
  <p>Collected by ${e(v.collectorName)}</p>
</section>
<footer>
  ${verification}
  ${templateFooterHtml(v.template)}
</footer>
</body>
</html>`;
}
