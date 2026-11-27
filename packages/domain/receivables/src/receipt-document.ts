import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { amountInWords } from './amount-words';
import type { ReceiptCancelCause } from './payment-reversal';
import type { ReceiptState } from './receipt-machine';

/**
 * I5 slice 6 (RCT-03, RCT-06, RCT-08, BR-PAY-05, OQ-98, OQ-104; ADR-0008 with Addendum A2): what a receipt document shows and
 * what the public verification answers. Pure: the caller passes the stored facts of the receipt (gathered once, at its first
 * render, from receivables' own rows and the published queries of tenancy, residency, property-registry and identity) and its
 * state now (the receipt row, its allocations and its ledger row). No clock, id or randomness is read here.
 */

/** RCT-08 / ADR-0008 A2: the non-personal validity indicator of the public page. */
export const RECEIPT_VERIFICATION_STATUSES = ['VALID', 'CANCELLED', 'SUBJECT_TO_REALISATION'] as const;
export type ReceiptVerificationStatus = (typeof RECEIPT_VERIFICATION_STATUSES)[number];

/** RCT-08: an issued receipt is valid, a provisional cheque receipt is subject to realisation, a cancelled one is cancelled. */
export function verificationStatusOf(state: ReceiptState): ReceiptVerificationStatus {
  if (state === 'issued') return 'VALID';
  if (state === 'provisional') return 'SUBJECT_TO_REALISATION';
  return 'CANCELLED';
}

/** ADR-0008: a token is 16 bytes from a CSPRNG, base64url without padding: exactly 22 characters of that alphabet. */
const TOKEN_RE = /^[A-Za-z0-9_-]{22}$/;

export function isVerificationToken(value: unknown): value is string {
  return typeof value === 'string' && TOKEN_RE.test(value);
}

/** RCT-08: the code printed under the QR, the token in groups of four (the public page drops the spaces). */
export function verificationCodeOf(token: string): string {
  return (token.match(/.{1,4}/g) ?? []).join(' ');
}

/** RCT-08: the public verification page of a token on the web app's origin. It names the token only (ADR-0008 point 5). */
export function verificationLinkOf(webBaseUrl: string, token: string): string {
  return `${webBaseUrl.replace(/\/+$/, '')}/verify/receipts/${token}`;
}

/** The five fields of the public answer (ADR-0008 A2): nothing else of the receipt, its payer or its tenant. */
export interface PublicReceiptVerification {
  readonly number: string;
  readonly date: string;
  readonly amount: { readonly minor: bigint; readonly currency: 'INR' };
  readonly propertyName: string;
  readonly status: ReceiptVerificationStatus;
}

export function publicVerificationOf(
  receipt: {
    readonly number: string;
    readonly issueDate: string;
    readonly amountMinor: bigint;
    readonly state: ReceiptState;
  },
  propertyName: string,
): PublicReceiptVerification {
  return {
    number: receipt.number,
    date: receipt.issueDate,
    amount: { minor: receipt.amountMinor, currency: 'INR' },
    propertyName,
    status: verificationStatusOf(receipt.state),
  };
}

export type ReceiptDocumentMode = 'cash' | 'cheque' | 'bank_transfer' | 'upi' | 'demand_draft' | 'online';

const MODE_LABELS: Readonly<Record<ReceiptDocumentMode, string>> = {
  cash: 'Cash',
  cheque: 'Cheque',
  bank_transfer: 'Bank transfer',
  upi: 'UPI',
  demand_draft: 'Demand draft',
  online: 'Online (gateway)',
};

const MASK = '••••';

function lastFour(value: string | null | undefined): string | null {
  const v = value?.trim() ?? '';
  if (v.length === 0) return null;
  return v.length <= 4 ? MASK : `${MASK}${v.slice(-4)}`;
}

/**
 * RCT-03 ("mode and reference", masked where personal): cash has none; a cheque shows its number and an offline transfer,
 * UPI or demand-draft reference shows its last four characters only (a UPI reference may carry the payer's address); an online
 * payment shows the gateway's payment id, which names no person.
 */
export function maskedReference(
  mode: ReceiptDocumentMode,
  reference: string | null,
  chequeNumber: string | null,
): string | null {
  if (mode === 'cash') return null;
  if (mode === 'cheque') return lastFour(chequeNumber);
  if (mode === 'online') return reference?.trim() ? reference.trim() : null;
  return lastFour(reference);
}

/** BR-MNY-01: paise as rupees with Indian grouping (lakh, crore) and two decimals: "₹ 1,18,000.00", "-₹ 0.20". */
export function formatIndianRupees(minor: bigint): string {
  const negative = minor < 0n;
  const abs = negative ? -minor : minor;
  const digits = (abs / 100n).toString();
  const head = digits.length > 3 ? digits.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',') + ',' : '';
  const rupees = digits.length > 3 ? `${head}${digits.slice(-3)}` : digits;
  const paise = (abs % 100n).toString().padStart(2, '0');
  return `${negative ? '-' : ''}₹ ${rupees}.${paise}`;
}

/**
 * The facts of a receipt as gathered once, at its first render, and stored with it (RCT-03): they never change afterwards, so a
 * later render (a cheque clearing, a cancellation) prints the same names and places.
 */
export interface ReceiptDocumentFacts {
  readonly receiptId: string;
  readonly number: string;
  /** The property-local day of issue (BR-MNY-06). */
  readonly issueDate: string;
  /** OQ-123: the payment's own date (display). */
  readonly paymentDate: string;
  readonly amountMinor: bigint;
  readonly propertyName: string;
  /** The property's address as printable lines (tenancy), empty when tenancy publishes none. */
  readonly propertyAddress: readonly string[];
  /** The collecting entity that numbered the receipt (OQ-01) and its tax registration (RCT-03 "tax number"). */
  readonly issuerName: string;
  readonly taxRegistration: string | null;
  /** The payer: the account's member, or the unit's primary occupant on the payment date; null when there is none. */
  readonly payerName: string | null;
  readonly unitLabel: string | null;
  /** The staff member who recorded an offline payment; null for an online payment. */
  readonly collectorName: string | null;
  readonly mode: ReceiptDocumentMode;
  readonly reference: string | null;
  readonly bankName: string | null;
  readonly chequeNumber: string | null;
}

/** The receipt as it stands at render time: its state and the money its payment moved (append-only rows). */
export interface ReceiptDocumentState {
  readonly state: ReceiptState;
  readonly receiptVersion: number;
  readonly cancelCause: ReceiptCancelCause | null;
  /** The property-local day of the cancellation, when known. */
  readonly cancelledOn: string | null;
  /** The invoices the payment settled (live allocations net of reversals), with their display numbers. */
  readonly settled: readonly { readonly invoiceNumber: string; readonly amountMinor: bigint }[];
  /** The account balance and advance right after the payment's ledger row; null while no ledger row exists (a cheque). */
  readonly balanceAfterMinor: bigint | null;
  readonly advanceAfterMinor: bigint | null;
}

/** What the document prints. Every value is display text; the template escapes each one. */
export interface ReceiptDocument {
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
  readonly balanceAfter: string | null;
  readonly advanceAfter: string | null;
  /** BR-PAY-05 / RCT-06: "Subject to Realisation" (provisional) or "Cancelled"; null for an issued receipt. */
  readonly watermark: 'Subject to Realisation' | 'Cancelled' | null;
  readonly cancelNote: string | null;
  /** RCT-08: the printed code and the public link, or null when the receipt has no readable token (a pre-0052 receipt). */
  readonly verification: { readonly code: string; readonly link: string } | null;
}

const CAUSE_TEXT: Readonly<Record<ReceiptCancelCause, string>> = {
  cheque_bounced: 'the cheque was returned unpaid',
  payment_reversed: 'the payment was reversed',
};

function cancelNoteOf(s: ReceiptDocumentState): string | null {
  if (s.state !== 'cancelled') return null;
  const when = s.cancelledOn ? `Cancelled on ${s.cancelledOn}` : 'Cancelled';
  return s.cancelCause ? `${when}: ${CAUSE_TEXT[s.cancelCause]}` : when;
}

/** RCT-03 / RCT-06 / BR-PAY-05 / OQ-104: the printable receipt from its stored facts and its state now. */
export function buildReceiptDocument(
  facts: ReceiptDocumentFacts,
  state: ReceiptDocumentState,
  verification: { readonly code: string; readonly link: string } | null,
): Result<ReceiptDocument, DomainError> {
  if (facts.amountMinor <= 0n)
    return err(
      domainError('VALIDATION_FAILED', 'Validation failed', [{ field: 'amount', message: 'must be positive' }]),
    );
  const words = amountInWords(facts.amountMinor);
  if (!words.ok) return words;
  const advance = state.advanceAfterMinor;
  return ok({
    receiptId: facts.receiptId,
    number: facts.number,
    date: facts.issueDate,
    paymentDate: facts.paymentDate,
    propertyName: facts.propertyName,
    propertyAddress: [...facts.propertyAddress],
    issuerName: facts.issuerName,
    taxRegistration: facts.taxRegistration,
    payerName: facts.payerName,
    unitLabel: facts.unitLabel,
    collectorName: facts.collectorName ?? (facts.mode === 'online' ? 'Online payment' : 'Not recorded'),
    modeLabel: MODE_LABELS[facts.mode],
    reference: maskedReference(facts.mode, facts.reference, facts.chequeNumber),
    bankName: facts.mode === 'cheque' || facts.mode === 'demand_draft' ? facts.bankName : null,
    amountFigures: formatIndianRupees(facts.amountMinor),
    amountWords: words.value,
    settled: state.settled.map((s) => ({ invoiceNumber: s.invoiceNumber, amount: formatIndianRupees(s.amountMinor) })),
    balanceAfter:
      state.state === 'provisional' || state.balanceAfterMinor === null
        ? null
        : formatIndianRupees(state.balanceAfterMinor),
    advanceAfter: advance !== null && advance > 0n ? formatIndianRupees(advance) : null,
    watermark:
      state.state === 'provisional' ? 'Subject to Realisation' : state.state === 'cancelled' ? 'Cancelled' : null,
    cancelNote: cancelNoteOf(state),
    verification,
  });
}
