import { NOTICE_CATALOGUE, type ChannelKind, type WhatsAppApprovalStatus } from '@propsquare/domain-communications';

/**
 * I7 slice 1 (COM-05, COM-15, NFR-15): the platform default texts, in English, externalised as data (one place to translate,
 * COM-14 is R2). Synthetic wording; no real person or organisation. The seeder writes them as the platform rows of migration
 * 0115; a property overrides them through the API. Loading them in a deployed environment is an operations step (proposed OQ).
 */
export interface PlatformDefaultTemplate {
  readonly templateKey: string;
  readonly channel: Extract<ChannelKind, 'email' | 'in_app'>;
  readonly language: 'en';
  readonly subject: string;
  readonly body: string;
}

export interface PlatformWhatsAppMapping {
  readonly templateKey: string;
  readonly providerTemplateName: string;
  readonly language: 'en';
  readonly variables: readonly string[];
  readonly bodyPreview: string;
  /** The approval status the fake provider reports (development and tests); a real provider is synchronised (COM-15). */
  readonly approvalStatus: WhatsAppApprovalStatus;
}

/** Per key: the subject (in-app title) and the one-paragraph message; the email adds a greeting and a sign-off. */
const TEXT: Readonly<Record<string, { readonly subject: string; readonly line: string }>> = {
  'identity.invitation': {
    subject: 'You are invited to {{tenant.name}} on PropSquare',
    line: 'You have been invited to join {{tenant.name}} as {{invitation.role}}. Accept the invitation before {{invitation.expiresAt}}: {{invitation.link}}',
  },
  'identity.otp': {
    subject: 'Your PropSquare verification code',
    line: 'Your verification code is {{otp.code}}. It expires at {{otp.expiresAt}}. Never share this code with anyone.',
  },
  'receivables.invoice.issued': {
    subject: 'Invoice {{invoice.number}} for {{term.unit}} {{unit.code}}',
    line: 'Invoice {{invoice.number}} of {{invoice.total}} for {{term.unit}} {{unit.code}} is due on {{invoice.dueDate}}. View and pay: {{invoice.link}}',
  },
  'receivables.receipt.issued': {
    subject: 'Receipt {{receipt.number}} for {{term.unit}} {{unit.code}}',
    line: 'We received {{receipt.amount}} on {{receipt.date}} for {{term.unit}} {{unit.code}}. Receipt {{receipt.number}}: {{receipt.link}}',
  },
  'receivables.receipt.provisional': {
    subject: 'Provisional receipt {{receipt.number}}',
    line: 'Your cheque of {{receipt.amount}} dated {{receipt.date}} for {{term.unit}} {{unit.code}} is received, subject to realisation. Provisional receipt {{receipt.number}}: {{receipt.link}}',
  },
  'receivables.receipt.cancelled': {
    subject: 'Receipt {{receipt.number}} cancelled',
    line: 'Receipt {{receipt.number}} of {{receipt.amount}} for {{term.unit}} {{unit.code}} has been cancelled. Details: {{receipt.link}}',
  },
  'receivables.receipt.duplicate': {
    subject: 'Copy of receipt {{receipt.number}}',
    line: 'Here is a copy of receipt {{receipt.number}} of {{receipt.amount}} dated {{receipt.date}} for {{term.unit}} {{unit.code}}: {{receipt.link}}',
  },
  'receivables.payment.paid-meanwhile': {
    subject: 'Your payment was kept as advance credit',
    line: 'Your payment of {{payment.amount}} on {{payment.date}} for {{term.unit}} {{unit.code}} arrived after the dues were settled, so it is kept as advance credit. Details: {{payment.link}}',
  },
  'receivables.payment.failed': {
    subject: 'Your payment did not go through',
    line: 'Your payment of {{payment.amount}} on {{payment.date}} for {{term.unit}} {{unit.code}} did not go through. No money was taken. Try again: {{payment.link}}',
  },
  'receivables.cheque.bounced': {
    subject: 'Your cheque was returned',
    line: 'Your cheque of {{payment.amount}} dated {{payment.date}} for {{term.unit}} {{unit.code}} was returned unpaid. The dues are open again: {{payment.link}}',
  },
  'receivables.payment.reversed': {
    subject: 'A payment was reversed',
    line: 'The payment of {{payment.amount}} on {{payment.date}} for {{term.unit}} {{unit.code}} was reversed. Details: {{payment.link}}',
  },
  'receivables.dues.reminder': {
    subject: '{{term.maintenance}} due for {{term.unit}} {{unit.code}}',
    line: 'A balance of {{invoice.balance}} on invoice {{invoice.number}} for {{term.unit}} {{unit.code}} is due on {{invoice.dueDate}}. Pay now: {{invoice.link}}',
  },
  'booking.confirmed': {
    subject: 'Booking confirmed: {{booking.amenity}}',
    line: 'Your booking of {{booking.amenity}} from {{booking.start}} to {{booking.end}} is confirmed. Details: {{booking.link}}',
  },
  'booking.approved': {
    subject: 'Booking approved: {{booking.amenity}}',
    line: 'Your booking of {{booking.amenity}} from {{booking.start}} to {{booking.end}} has been approved. Details: {{booking.link}}',
  },
  'booking.pending_approval': {
    subject: 'Booking awaiting approval: {{booking.amenity}}',
    line: 'Your booking of {{booking.amenity}} from {{booking.start}} to {{booking.end}} is waiting for approval by the management. Details: {{booking.link}}',
  },
  'booking.reminder': {
    subject: 'Reminder: {{booking.amenity}} at {{booking.start}}',
    line: 'This is a reminder of your booking of {{booking.amenity}} from {{booking.start}} to {{booking.end}}. Details: {{booking.link}}',
  },
  'booking.cancelled': {
    subject: 'Booking cancelled: {{booking.amenity}}',
    line: 'Your booking of {{booking.amenity}} from {{booking.start}} is cancelled. Refund: {{refund.amount}}. Details: {{booking.link}}',
  },
  'booking.cancelled.property': {
    subject: 'Booking cancelled by the management: {{booking.amenity}}',
    line: 'The management cancelled your booking of {{booking.amenity}} from {{booking.start}}. Refund: {{refund.amount}}. Details: {{booking.link}}',
  },
  'booking.rejected': {
    subject: 'Booking not approved: {{booking.amenity}}',
    line: 'Your booking request for {{booking.amenity}} from {{booking.start}} was not approved. Details: {{booking.link}}',
  },
  'booking.rejected.not_decided_before_start': {
    subject: 'Booking not decided in time: {{booking.amenity}}',
    line: 'Your booking request for {{booking.amenity}} from {{booking.start}} was not decided before it started, so it is closed. Details: {{booking.link}}',
  },
  'booking.payment_unplaced': {
    subject: 'Your booking payment is kept as credit',
    line: 'Your payment of {{payment.amount}} for {{booking.amenity}} arrived after the slot was released, so it is kept as advance credit. Details: {{booking.link}}',
  },
  'booking.refund_credited': {
    subject: 'Refund credited for {{booking.amenity}}',
    line: 'A refund of {{refund.amount}} for your booking of {{booking.amenity}} from {{booking.start}} is credited to your account. Details: {{booking.link}}',
  },
  'booking.deposit_released': {
    subject: 'Deposit released for {{booking.amenity}}',
    line: 'Your deposit of {{deposit.held}} for {{booking.amenity}} on {{booking.start}} is released: {{deposit.released}} credited, {{deposit.deducted}} deducted. Details: {{booking.link}}',
  },
  'booking.deposit_forfeited': {
    subject: 'Deposit forfeited for {{booking.amenity}}',
    line: 'Your deposit of {{deposit.held}} for {{booking.amenity}} on {{booking.start}} is forfeited: {{deposit.deducted}} deducted, {{deposit.released}} released. Details: {{booking.link}}',
  },
  'staff.booking.approval_needed': {
    subject: 'Approval needed: {{booking.amenity}} for {{member.name}}',
    line: '{{member.name}} ({{term.unit}} {{unit.code}}) asked to book {{booking.amenity}} from {{booking.start}} to {{booking.end}}. Review: {{booking.link}}',
  },
  'staff.invoice_run.awaiting_approval': {
    subject: 'Invoice run {{run.period}} awaits approval',
    line: 'The invoice run for {{run.period}} with {{run.invoiceCount}} invoices is ready for approval. Review: {{run.link}}',
  },
  'staff.invoice_run.posted': {
    subject: 'Invoice run {{run.period}} posted',
    line: 'The invoice run for {{run.period}} posted {{run.invoiceCount}} invoices. Details: {{run.link}}',
  },
  'staff.invoice_run.failed': {
    subject: 'Invoice run {{run.period}} needs attention',
    line: 'The invoice run for {{run.period}} stopped after {{run.invoiceCount}} invoices and needs attention. Details: {{run.link}}',
  },
  'staff.payment.confirmation_needed': {
    subject: 'Payment confirmation needed: {{payment.amount}}',
    line: 'A payment of {{payment.amount}} from {{payer.name}} on {{payment.date}} for {{term.unit}} {{unit.code}} needs confirmation. Review: {{payment.link}}',
  },
  'staff.payment.reversal_requested': {
    subject: 'Payment reversal requested: {{payment.amount}}',
    line: 'A reversal of the payment of {{payment.amount}} from {{payer.name}} on {{payment.date}} is requested. Review: {{payment.link}}',
  },
  'staff.booking.payment_reversed': {
    subject: 'Booking payment reversed: {{booking.amenity}}',
    line: 'The payment of {{payment.amount}} for the booking of {{booking.amenity}} from {{booking.start}} was reversed. Review: {{booking.link}}',
  },
  'communications.announcement': {
    subject: '{{announcement.title}}',
    line: '{{property.name}} has a new announcement: {{announcement.title}}. Read it here: {{announcement.link}}',
  },
  'communications.plan_limit_reached': {
    subject: 'Message limit reached for {{usage.month}}',
    line: '{{tenant.name}} has sent {{usage.sent}} of {{usage.limit}} included messages in {{usage.month}}. Transactional notices continue.',
  },
};

/** The WhatsApp variables per key: who and where, then the key's own facts (never a link to a secret, never a secret). */
const WA: Readonly<Record<string, readonly string[]>> = {
  'receivables.invoice.issued': ['invoice.number', 'invoice.total', 'invoice.dueDate'],
  'receivables.receipt.issued': ['receipt.number', 'receipt.amount', 'receipt.date'],
  'receivables.receipt.provisional': ['receipt.number', 'receipt.amount', 'receipt.date'],
  'receivables.receipt.cancelled': ['receipt.number', 'receipt.amount', 'receipt.date'],
  'receivables.receipt.duplicate': ['receipt.number', 'receipt.amount', 'receipt.date'],
  'receivables.dues.reminder': ['invoice.number', 'invoice.balance', 'invoice.dueDate'],
  'staff.invoice_run.awaiting_approval': ['run.period', 'run.invoiceCount'],
  'staff.invoice_run.posted': ['run.period', 'run.invoiceCount'],
  'staff.invoice_run.failed': ['run.period', 'run.invoiceCount'],
  'communications.announcement': ['announcement.title'],
  'communications.plan_limit_reached': ['usage.month', 'usage.sent', 'usage.limit'],
};
const waFacts = (key: string, mergeFields: readonly string[]): readonly string[] => {
  const own = WA[key];
  if (own) return own;
  if (key.startsWith('booking.') || key.startsWith('staff.booking.')) return ['booking.amenity', 'booking.start'];
  if (mergeFields.includes('payment.amount')) return ['payment.amount', 'payment.date'];
  throw new Error(`no WhatsApp variables for ${key}`);
};

/**
 * The fake provider's statuses (development and tests): most are approved; the announcement is still pending and the booking
 * reminder paused, so the skip path (`template_not_approved`, OQ-334) is visible in the demo.
 */
const NOT_APPROVED: Readonly<Record<string, WhatsAppApprovalStatus>> = {
  'communications.announcement': 'pending',
  'booking.reminder': 'paused',
  'staff.invoice_run.failed': 'rejected',
};

const textOf = (key: string) => {
  const t = TEXT[key];
  if (!t) throw new Error(`no default text for ${key}`);
  return t;
};

/** A subject without its placeholders, for the WhatsApp preview line. */
const headline = (subject: string): string =>
  subject
    .replace(/\{\{[^}]*\}\}/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[\s:]+$/, '')
    .trim() || 'a new notice';

export const PLATFORM_DEFAULT_TEMPLATES: readonly PlatformDefaultTemplate[] = NOTICE_CATALOGUE.flatMap((e) =>
  e.channels
    .filter((c): c is 'email' | 'in_app' => c === 'email' || c === 'in_app')
    .map((channel) => {
      const t = textOf(e.templateKey);
      return {
        templateKey: e.templateKey,
        channel,
        language: 'en' as const,
        subject: t.subject,
        body: channel === 'email' ? `Dear {{recipient.name}},\n\n${t.line}\n\nRegards,\n{{property.name}}` : t.line,
      };
    }),
);

export const PLATFORM_WHATSAPP_MAPPINGS: readonly PlatformWhatsAppMapping[] = NOTICE_CATALOGUE.filter((e) =>
  e.channels.includes('whatsapp'),
).map((e) => {
  const variables = ['recipient.name', 'property.name', ...waFacts(e.templateKey, e.mergeFields)];
  const facts = variables
    .slice(2)
    .map((_, i) => `{{${i + 3}}}`)
    .join(', ');
  return {
    templateKey: e.templateKey,
    providerTemplateName: `ps_${e.templateKey.replace(/[.-]/g, '_')}_v1`,
    language: 'en' as const,
    variables,
    bodyPreview: `Hello {{1}}, ${headline(textOf(e.templateKey).subject)} at {{2}}: ${facts}.`,
    approvalStatus: NOT_APPROVED[e.templateKey] ?? 'approved',
  };
});
