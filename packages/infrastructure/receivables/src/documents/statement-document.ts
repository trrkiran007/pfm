/**
 * BIL-13 statement document: the HTML the worker's renderer turns into a PDF (ADR-0003, OQ-79). Pure: it reads only the
 * statement it is given. Every value passes through `escapeHtml`; the document holds no external reference, so Chromium with
 * JavaScript off and every request blocked renders it unchanged. It shows no name, contact or unit: the ledger's own facts.
 */
import { escapeHtml, formatPaise } from './invoice-document';

export interface StatementDocumentLine {
  readonly seq: number;
  readonly businessDate: string;
  readonly entryType: string;
  readonly balanceDeltaMinor: number;
  readonly advanceDeltaMinor: number;
  readonly runningBalanceMinor: number;
  readonly runningAdvanceMinor: number;
}

export interface StatementDocumentView {
  readonly exportId: string;
  readonly from: string;
  readonly to: string;
  /** m13 (fix 3, BIL-13): the issuer (collecting entity legal name), the property name and the account label, as text. */
  readonly issuerName: string | null;
  readonly propertyName: string | null;
  readonly accountLabel: string;
  readonly opening: { readonly balanceMinor: number; readonly advanceMinor: number };
  readonly lines: readonly StatementDocumentLine[];
  readonly closing: { readonly balanceMinor: number; readonly advanceMinor: number };
}

const money = (minor: number): string => formatPaise(BigInt(minor));

const STYLE = `
  body { font-family: "Helvetica", "Arial", sans-serif; color: #111; margin: 0; padding: 24px; font-size: 12px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  table { width: 100%; border-collapse: collapse; margin-top: 8px; }
  th, td { border-bottom: 1px solid #ccc; padding: 4px 6px; text-align: left; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  .total { font-weight: bold; }
`;

/**
 * I6 slice 5 fix F9 (OQ-271, owner ruling R23; BIL-13): each ledger entry type in words, as the web statement pages say them
 * (messages/en.json `billing.statement.entryType.*`). A type not listed is shown by its code, never dropped.
 */
const ENTRY_TYPE_WORDS: Readonly<Record<string, string>> = {
  opening_due: 'Opening due',
  opening_advance: 'Opening advance',
  invoice_posted: 'Invoice',
  invoice_cancelled: 'Invoice cancelled',
  credit_applied: 'Credit applied',
  credit_reversed: 'Credit reversed',
  payment_received: 'Payment received',
  payment_reversed: 'Payment reversed',
  cheque_bounced: 'Cheque bounced',
  allocation_cleared: 'Cheque cleared',
  booking_refund: 'Booking refund',
  // I6 slice 8 (R32 / OQ-294, BKG-12): a released booking deposit.
  deposit_released: 'Deposit released',
};

const entryTypeWords = (t: string): string => (Object.hasOwn(ENTRY_TYPE_WORDS, t) ? ENTRY_TYPE_WORDS[t]! : t);

/** The HTML document of one statement: the period, the opening, each ledger line with its running balance, and the closing. */
export function renderStatementHtml(v: StatementDocumentView): string {
  const e = escapeHtml;
  const rows = v.lines
    .map(
      (l) => `<tr>
        <td>${e(l.businessDate)}</td>
        <td>${e(entryTypeWords(l.entryType))}</td>
        <td class="num">${money(l.balanceDeltaMinor)}</td>
        <td class="num">${money(l.advanceDeltaMinor)}</td>
        <td class="num">${money(l.runningBalanceMinor)}</td>
        <td class="num">${money(l.runningAdvanceMinor)}</td>
      </tr>`,
    )
    .join('\n');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Statement ${e(v.exportId)}</title>
<style>${STYLE}</style>
</head>
<body>
<header>
  <h1>Account statement</h1>
  <p>Issued by ${v.issuerName === null ? '&mdash;' : e(v.issuerName)}</p>
  <p>Property ${v.propertyName === null ? '&mdash;' : e(v.propertyName)} &middot; ${e(v.accountLabel)}</p>
  <p>Period ${e(v.from)} to ${e(v.to)}</p>
  <p>Opening balance ${money(v.opening.balanceMinor)} &middot; Opening advance ${money(v.opening.advanceMinor)}</p>
</header>
<section>
  <table>
    <thead>
      <tr><th>Date</th><th>Entry</th><th class="num">Balance change</th><th class="num">Advance change</th><th class="num">Running balance</th><th class="num">Running advance</th></tr>
    </thead>
    <tbody>
${rows}
    </tbody>
  </table>
</section>
<footer>
  <p class="total">Closing balance ${money(v.closing.balanceMinor)} &middot; Closing advance ${money(v.closing.advanceMinor)}</p>
</footer>
</body>
</html>`;
}
