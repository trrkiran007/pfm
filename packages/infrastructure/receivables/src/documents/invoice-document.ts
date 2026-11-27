/**
 * BIL-07 invoice document: the HTML that the worker's renderer turns into a PDF (ADR-0003, OQ-79). Pure: it reads only the
 * snapshot it is given (BR-BIL-03), so a re-render of the same snapshot gives the same text. Every value passes through
 * `escapeHtml`; the document holds no external reference (no script, link, image, font, import or url()), so Chromium with
 * JavaScript off and every request blocked renders it unchanged (OQ-78: no contact details, OQ-77: a signed-in link by id).
 */

import { escapeHtml, templateFooterHtml, templateHeaderHtml, type DocumentTemplateView } from './document-html';

export { escapeHtml } from './document-html';

/** One charge line of the snapshot. Money is bigint paise (BR-MNY-01). */
export interface InvoiceDocumentLine {
  readonly kind: 'charge' | 'round_off';
  readonly description: string;
  readonly hsnSac: string | null;
  readonly taxRateBp: bigint;
  readonly amountMinor: bigint;
  readonly taxMinor: bigint;
  readonly cgstMinor: bigint;
  readonly sgstMinor: bigint;
}

/** Everything the document shows, as stored at posting; nothing is read from the live catalogue, unit or member. */
export interface InvoiceDocumentView {
  readonly invoiceId: string;
  readonly number: string;
  /** C1 (fix 3): true when the invoice is cancelled (cancelled_at set); the CANCELLED mark follows it. */
  readonly cancelled?: boolean;
  /** O1 (OQ-93): the cancellation date in the property timezone, or null; shown when stored. */
  readonly cancelledOn: string | null;
  readonly issueDate: string;
  readonly dueDate: string;
  readonly entityLegalName: string;
  readonly entityTaxRegistration: string | null;
  /** The bill-to person's name, or null for a vacant unit with no person (BIL-07). */
  readonly billToName: string | null;
  /** The unit's label at posting (BR-BIL-03), or null for a member-only account. */
  readonly unitLabel: string | null;
  readonly lines: readonly InvoiceDocumentLine[];
  readonly subtotalMinor: bigint;
  readonly taxMinor: bigint;
  readonly roundOffMinor: bigint;
  readonly totalMinor: bigint;
  readonly previousBalanceMinor: bigint;
  /** OQ-77: the signed-in deep link to the invoice by its UUID, as a path (no host, no token). */
  readonly deepLink: string;
  /** I5 slice 6 (RCT-04, OQ-100): the template in force when the invoice was posted, or none (printed exactly as before). */
  readonly template?: DocumentTemplateView | null;
}

/** Paise as rupees with two decimals and Indian-style thousands separators (1,179.80; -0.20). */
export function formatPaise(minor: bigint): string {
  const negative = minor < 0n;
  const abs = negative ? -minor : minor;
  const rupees = (abs / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const paise = (abs % 100n).toString().padStart(2, '0');
  return `${negative ? '-' : ''}${rupees}.${paise}`;
}

const percent = (bp: bigint): string => formatPaise(bp).replace(/\.00$/, '');

const STYLE = `
  body { font-family: "Helvetica", "Arial", sans-serif; color: #111; margin: 0; padding: 24px; font-size: 12px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  h2 { font-size: 13px; margin: 14px 0 4px; }
  header, section { margin-bottom: 10px; }
  table { width: 100%; border-collapse: collapse; margin-top: 8px; }
  th, td { border-bottom: 1px solid #ccc; padding: 4px 6px; text-align: left; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  .totals td { border: none; }
  .total { font-weight: bold; }
`;

/** The HTML document of one invoice snapshot. The bill-to block never shows an email, a mobile or a bank identifier. */
export function renderInvoiceHtml(v: InvoiceDocumentView): string {
  const e = escapeHtml;
  // C1 (fix 3): the mark follows cancelled_at (the flag); a stored cancellation date alone also marks the invoice.
  const isCancelled = v.cancelled === true || v.cancelledOn !== null;
  const charges = v.lines.filter((l) => l.kind === 'charge');
  const cgst = charges.reduce((sum, l) => sum + l.cgstMinor, 0n);
  const sgst = charges.reduce((sum, l) => sum + l.sgstMinor, 0n);
  const rows = charges
    .map(
      (l) => `<tr>
        <td>${e(l.description)}</td>
        <td>${e(l.hsnSac ?? '')}</td>
        <td class="num">${percent(l.taxRateBp)}%</td>
        <td class="num">${formatPaise(l.amountMinor)}</td>
        <td class="num">${formatPaise(l.cgstMinor)}</td>
        <td class="num">${formatPaise(l.sgstMinor)}</td>
        <td class="num">${formatPaise(l.amountMinor + l.taxMinor)}</td>
      </tr>`,
    )
    .join('\n');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Invoice ${e(v.number)}</title>
<style>${STYLE}</style>
</head>
<body>
<header>${templateHeaderHtml(v.template)}
  <h1>Tax invoice</h1>
  <p>Invoice ${e(v.number)}</p>${
    isCancelled
      ? `<div style="position:fixed;top:38%;left:8%;font-size:96px;font-weight:700;color:rgba(190,0,0,0.22);transform:rotate(-30deg)">CANCELLED</div>`
      : ''
  }${v.cancelledOn === null ? '' : `<p>Cancelled on ${e(v.cancelledOn)}</p>`}
  <p>Issue date ${e(v.issueDate)} &middot; Due date ${e(v.dueDate)}</p>
  <p>Issued by ${e(v.entityLegalName)}${v.entityTaxRegistration ? ` &middot; GST ${e(v.entityTaxRegistration)}` : ''}</p>
</header>
<section>
  <h2>Bill to</h2>
  <p>${v.billToName === null ? '&mdash;' : e(v.billToName)}</p>
  ${v.unitLabel === null ? '' : `<p>Unit ${e(v.unitLabel)}</p>`}
</section>
<section>
  <table>
    <thead>
      <tr><th>Description</th><th>HSN/SAC</th><th class="num">Rate</th><th class="num">Amount</th><th class="num">CGST</th><th class="num">SGST</th><th class="num">Line total</th></tr>
    </thead>
    <tbody>
${rows}
    </tbody>
  </table>
  <table class="totals">
    <tr><td></td><td class="num">Subtotal</td><td class="num">${formatPaise(v.subtotalMinor)}</td></tr>
    <tr><td></td><td class="num">CGST</td><td class="num">${formatPaise(cgst)}</td></tr>
    <tr><td></td><td class="num">SGST</td><td class="num">${formatPaise(sgst)}</td></tr>
    <tr><td></td><td class="num">Round-off</td><td class="num">${formatPaise(v.roundOffMinor)}</td></tr>
    <tr class="total"><td></td><td class="num">Total</td><td class="num">${formatPaise(v.totalMinor)}</td></tr>
    <tr><td></td><td class="num">Previous balance (not included in the total above)</td><td class="num">${formatPaise(v.previousBalanceMinor)}</td></tr>
  </table>
</section>
<footer>
  <p><a href="${e(v.deepLink)}">View this invoice in the app</a></p>${templateFooterHtml(v.template)}
</footer>
</body>
</html>`;
}
