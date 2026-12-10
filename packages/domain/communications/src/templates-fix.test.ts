import { describe, expect, it } from 'vitest';
import {
  NOTICE_CATALOGUE,
  SECRET_TEMPLATES,
  allowedMergeFields,
  catalogueEntry,
  isMoneyValue,
  renderTemplate,
  sampleValuesFor,
  secretTemplate,
  validateTemplateContent,
} from './index';

/**
 * I7 slice 1 fix pass (owner rulings 2026-12-10): R8 / OQ-350 secret templates are versioned constants of the domain; R13 / OQ-355
 * architect minors m3 (the merge-field allowlist only grows) and m10 (money values are never negative).
 */
const CTX = { timeZone: 'Asia/Kolkata' };

describe('OQ-350 the secret templates are versioned constants of the domain', () => {
  const secret = NOTICE_CATALOGUE.filter((e) => e.secret);

  it('OQ-350: every secret key has one constant per text channel, versioned, and nothing else has one', () => {
    const expected = secret.flatMap((e) =>
      e.channels.filter((c) => c === 'email' || c === 'in_app').map((c) => `${e.templateKey}|${c}|en`),
    );
    expect(SECRET_TEMPLATES.map((t) => `${t.templateKey}|${t.channel}|${t.language}`).sort()).toEqual(expected.sort());
    for (const t of SECRET_TEMPLATES)
      expect(Number.isSafeInteger(t.version) && t.version >= 1, t.templateKey).toBe(true);
    expect(secretTemplate('booking.confirmed', 'email')).toBeNull();
    expect(secretTemplate('identity.otp', 'whatsapp')).toBeNull();
  });

  it('OQ-350: each constant passes the save rules and renders with sample data', () => {
    for (const t of SECRET_TEMPLATES) {
      const entry = catalogueEntry(t.templateKey)!;
      expect(validateTemplateContent(entry, t.channel, t).ok, t.templateKey).toBe(true);
      const r = renderTemplate(entry, t, sampleValuesFor(entry), CTX);
      expect(r.ok, t.templateKey).toBe(true);
    }
    expect(secretTemplate('identity.otp', 'email')?.body).toContain('{{otp.code}}');
    expect(secretTemplate('identity.invitation', 'email')?.body).toContain('{{invitation.link}}');
  });

  it('OQ-350: the constants are frozen (a text change is a new version, never an edit in place)', () => {
    expect(Object.isFrozen(SECRET_TEMPLATES)).toBe(true);
    for (const t of SECRET_TEMPLATES) expect(Object.isFrozen(t)).toBe(true);
  });
});

/**
 * m3: the merge-field allowlist of every key as of I7 slice 1. Additive only: a key may gain fields, never lose one (a saved
 * override naming a dropped field would stop rendering). New keys need no entry here.
 */
const ALLOWLIST_I7_S1: Readonly<Record<string, readonly string[]>> = {
  'identity.invitation': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'tenant.name',
    'invitation.link',
    'invitation.role',
    'invitation.expiresAt',
  ],
  'identity.otp': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'otp.code',
    'otp.expiresAt',
  ],
  'receivables.invoice.issued': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'unit.code',
    'invoice.number',
    'invoice.total',
    'invoice.dueDate',
    'invoice.link',
  ],
  'receivables.receipt.issued': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'unit.code',
    'receipt.number',
    'receipt.amount',
    'receipt.date',
    'receipt.link',
  ],
  'receivables.receipt.provisional': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'unit.code',
    'receipt.number',
    'receipt.amount',
    'receipt.date',
    'receipt.link',
  ],
  'receivables.receipt.cancelled': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'unit.code',
    'receipt.number',
    'receipt.amount',
    'receipt.date',
    'receipt.link',
  ],
  'receivables.receipt.duplicate': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'unit.code',
    'receipt.number',
    'receipt.amount',
    'receipt.date',
    'receipt.link',
  ],
  'receivables.payment.paid-meanwhile': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'unit.code',
    'payment.amount',
    'payment.date',
    'payment.link',
  ],
  'receivables.payment.failed': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'unit.code',
    'payment.amount',
    'payment.date',
    'payment.link',
  ],
  'receivables.cheque.bounced': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'unit.code',
    'payment.amount',
    'payment.date',
    'payment.link',
  ],
  'receivables.payment.reversed': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'unit.code',
    'payment.amount',
    'payment.date',
    'payment.link',
  ],
  'receivables.dues.reminder': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'unit.code',
    'invoice.number',
    'invoice.balance',
    'invoice.dueDate',
    'invoice.link',
  ],
  'booking.confirmed': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'unit.code',
    'booking.amenity',
    'booking.start',
    'booking.end',
    'booking.link',
  ],
  'booking.approved': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'unit.code',
    'booking.amenity',
    'booking.start',
    'booking.end',
    'booking.link',
  ],
  'booking.pending_approval': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'unit.code',
    'booking.amenity',
    'booking.start',
    'booking.end',
    'booking.link',
  ],
  'booking.reminder': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'unit.code',
    'booking.amenity',
    'booking.start',
    'booking.end',
    'booking.link',
  ],
  'booking.cancelled': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'unit.code',
    'booking.amenity',
    'booking.start',
    'booking.end',
    'booking.link',
    'refund.amount',
  ],
  'booking.cancelled.property': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'unit.code',
    'booking.amenity',
    'booking.start',
    'booking.end',
    'booking.link',
    'refund.amount',
  ],
  'booking.rejected': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'unit.code',
    'booking.amenity',
    'booking.start',
    'booking.end',
    'booking.link',
  ],
  'booking.rejected.not_decided_before_start': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'unit.code',
    'booking.amenity',
    'booking.start',
    'booking.end',
    'booking.link',
  ],
  'booking.payment_unplaced': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'unit.code',
    'booking.amenity',
    'booking.start',
    'booking.end',
    'booking.link',
    'payment.amount',
  ],
  'booking.refund_credited': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'unit.code',
    'booking.amenity',
    'booking.start',
    'booking.end',
    'booking.link',
    'refund.amount',
  ],
  'booking.deposit_released': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'unit.code',
    'booking.amenity',
    'booking.start',
    'booking.end',
    'booking.link',
    'deposit.held',
    'deposit.released',
    'deposit.deducted',
  ],
  'booking.deposit_forfeited': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'unit.code',
    'booking.amenity',
    'booking.start',
    'booking.end',
    'booking.link',
    'deposit.held',
    'deposit.released',
    'deposit.deducted',
  ],
  'staff.booking.approval_needed': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'unit.code',
    'booking.amenity',
    'booking.start',
    'booking.end',
    'booking.link',
    'member.name',
  ],
  'staff.invoice_run.awaiting_approval': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'run.period',
    'run.invoiceCount',
    'run.link',
  ],
  'staff.invoice_run.posted': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'run.period',
    'run.invoiceCount',
    'run.link',
  ],
  'staff.invoice_run.failed': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'run.period',
    'run.invoiceCount',
    'run.link',
  ],
  'staff.payment.confirmation_needed': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'unit.code',
    'payment.amount',
    'payment.date',
    'payment.link',
    'payer.name',
  ],
  'staff.payment.reversal_requested': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'unit.code',
    'payment.amount',
    'payment.date',
    'payment.link',
    'payer.name',
  ],
  'staff.booking.payment_reversed': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'unit.code',
    'booking.amenity',
    'booking.start',
    'booking.end',
    'booking.link',
    'payment.amount',
  ],
  'communications.announcement': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'announcement.title',
    'announcement.link',
  ],
  'communications.plan_limit_reached': [
    'recipient.name',
    'property.name',
    'term.unit',
    'term.member',
    'term.amenity',
    'term.maintenance',
    'tenant.name',
    'usage.month',
    'usage.sent',
    'usage.limit',
  ],
};

describe('COM-05 the merge-field allowlist only grows (m3)', () => {
  it('COM-05: every key of the I7 slice 1 snapshot still exists and still allows each of its fields', () => {
    for (const [key, fields] of Object.entries(ALLOWLIST_I7_S1)) {
      const entry = catalogueEntry(key);
      expect(entry, key).toBeDefined();
      expect(allowedMergeFields(entry!), key).toEqual(expect.arrayContaining([...fields]));
    }
  });
});

describe('NFR-15 a money merge value is never negative (m10)', () => {
  it.each(['-0', '-1', '-150', '-9223372036854775807'])('NFR-15: %j is refused', (v) => {
    expect(isMoneyValue(v)).toBe(false);
  });

  it('NFR-15: a negative bigint is refused; zero and positive values pass', () => {
    expect(isMoneyValue(-1n)).toBe(false);
    expect(isMoneyValue(0n)).toBe(true);
    expect(isMoneyValue('0')).toBe(true);
    expect(isMoneyValue('150000')).toBe(true);
  });
});
