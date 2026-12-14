import { NOTICE_CATALOGUE, type ChannelKind, type WhatsAppApprovalStatus } from '@propsquare/domain-communications';

/**
 * I7 slice 1 (COM-05, COM-15, NFR-15): the platform default texts, in English, externalised as data (one place to translate,
 * COM-14 is R2). Synthetic wording; no real person or organisation. Migration 0117 loads them as the platform rows (generated
 * from these constants by infra/db/scripts/generate-communications-platform-templates.mjs; a parity test pins the migrated rows
 * to them, R6 / OQ-348); a later wording change is a new migration. A property overrides them through the API.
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
  /**
   * The approval status the fake provider reports (development and tests). Migration 0117 loads every mapping `pending`; only a
   * provider sync approves one (COM-15, R6 / OQ-348).
   */
  readonly approvalStatus: WhatsAppApprovalStatus;
}

/**
 * Per key: the subject (in-app title) and the one-paragraph message; the email adds a greeting and a sign-off. R22 / OQ-369: the
 * invoice, receipt, payment and dues texts name the billed account as {{account.label}} (the unit code, or the member number of
 * a membership account), loaded by migration 0123 (the 0117 rows held `{{term.unit}} {{unit.code}}`).
 */
const TEXT: Readonly<Record<string, { readonly subject: string; readonly line: string }>> = {
  'receivables.invoice.issued': {
    subject: 'Invoice {{invoice.number}} for {{account.label}}',
    line: 'Invoice {{invoice.number}} of {{invoice.total}} for {{account.label}} is due on {{invoice.dueDate}}. View and pay: {{invoice.link}}',
  },
  'receivables.receipt.issued': {
    subject: 'Receipt {{receipt.number}} for {{account.label}}',
    line: 'We received {{receipt.amount}} on {{receipt.date}} for {{account.label}}. Receipt {{receipt.number}}: {{receipt.link}}',
  },
  'receivables.receipt.provisional': {
    subject: 'Provisional receipt {{receipt.number}}',
    line: 'Your cheque of {{receipt.amount}} dated {{receipt.date}} for {{account.label}} is received, subject to realisation. Provisional receipt {{receipt.number}}: {{receipt.link}}',
  },
  'receivables.receipt.cancelled': {
    subject: 'Receipt {{receipt.number}} cancelled',
    line: 'Receipt {{receipt.number}} of {{receipt.amount}} for {{account.label}} has been cancelled. Details: {{receipt.link}}',
  },
  'receivables.receipt.duplicate': {
    subject: 'Copy of receipt {{receipt.number}}',
    line: 'Here is a copy of receipt {{receipt.number}} of {{receipt.amount}} dated {{receipt.date}} for {{account.label}}: {{receipt.link}}',
  },
  'receivables.payment.paid-meanwhile': {
    subject: 'Your payment was kept as advance credit',
    line: 'Your payment of {{payment.amount}} on {{payment.date}} for {{account.label}} arrived after the dues were settled, so it is kept as advance credit. Details: {{payment.link}}',
  },
  'receivables.payment.failed': {
    subject: 'Your payment did not go through',
    line: 'Your payment of {{payment.amount}} on {{payment.date}} for {{account.label}} did not go through. No money was taken. Try again: {{payment.link}}',
  },
  'receivables.cheque.bounced': {
    subject: 'Your cheque was returned',
    line: 'Your cheque of {{payment.amount}} dated {{payment.date}} for {{account.label}} was returned unpaid. The dues are open again: {{payment.link}}',
  },
  'receivables.payment.reversed': {
    subject: 'A payment was reversed',
    line: 'The payment of {{payment.amount}} on {{payment.date}} for {{account.label}} was reversed. Details: {{payment.link}}',
  },
  'receivables.dues.reminder': {
    subject: '{{term.maintenance}} due for {{account.label}}',
    line: 'A balance of {{invoice.balance}} on invoice {{invoice.number}} for {{account.label}} is due on {{invoice.dueDate}}. Pay now: {{invoice.link}}',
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
  // I7 slice 5 (OQ-296, R23 / OQ-370): the released notice says how much was kept and how much of the credit went against the
  // booking invoice (migration 0127; 0117 is never edited).
  'booking.deposit_released': {
    subject: 'Deposit released for {{booking.amenity}}',
    line: 'Your deposit of {{deposit.held}} for {{booking.amenity}} on {{booking.start}} is released. {{deposit.deducted}} was kept and {{deposit.released}} is credited to your account, of which {{deposit.applied}} went against your booking invoice. Details: {{booking.link}}',
  },
  'booking.deposit_forfeited': {
    subject: 'Deposit forfeited for {{booking.amenity}}',
    line: 'Your deposit of {{deposit.held}} for {{booking.amenity}} on {{booking.start}} is forfeited: {{deposit.deducted}} deducted, {{deposit.released}} released. Details: {{booking.link}}',
  },
  'staff.booking.approval_needed': {
    subject: 'Approval needed: {{booking.amenity}} for {{member.name}}',
    line: '{{member.name}} ({{account.label}}) asked to book {{booking.amenity}} from {{booking.start}} to {{booking.end}}. Review: {{booking.link}}',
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
    line: 'A payment of {{payment.amount}} from {{payer.name}} on {{payment.date}} for {{account.label}} needs confirmation. Review: {{payment.link}}',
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
  // I7 slice 7 fix (R47, OQ-434): the author's notice that the system cancelled a scheduled announcement (migration 0142).
  'communications.announcement.auto_cancelled': {
    subject: 'Announcement not sent: {{announcement.title}}',
    line: 'Your scheduled announcement "{{announcement.title}}" was cancelled and not sent: {{announcement.cancelReason}}.',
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
  'communications.announcement.auto_cancelled': ['announcement.title', 'announcement.cancelReason'],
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

/** OQ-388 (R32): tenant-level notices have no property; their email signs off with the tenant's name. */
const TENANT_LEVEL: ReadonlySet<string> = new Set(['communications.plan_limit_reached']);
const signOff = (key: string) => (TENANT_LEVEL.has(key) ? '{{tenant.name}}' : '{{property.name}}');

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

/** R8 / OQ-350: the secret notices are not here; their texts are the domain's SECRET_TEMPLATES constants. */
export const PLATFORM_DEFAULT_TEMPLATES: readonly PlatformDefaultTemplate[] = NOTICE_CATALOGUE.filter(
  (e) => !e.secret,
).flatMap((e) =>
  e.channels
    .filter((c): c is 'email' | 'in_app' => c === 'email' || c === 'in_app')
    .map((channel) => {
      const t = textOf(e.templateKey);
      return {
        templateKey: e.templateKey,
        channel,
        language: 'en' as const,
        subject: t.subject,
        body:
          channel === 'email' ? `Dear {{recipient.name}},\n\n${t.line}\n\nRegards,\n${signOff(e.templateKey)}` : t.line,
      };
    }),
);

/**
 * The keys added to the catalogue after the receipt `_v2` mappings (R1: their v1 mappings are appended after those, so the list
 * only grows at its end).
 */
const LATER_KEYS: ReadonlySet<string> = new Set(['communications.announcement.auto_cancelled']);

const v1Of = (e: (typeof NOTICE_CATALOGUE)[number]): PlatformWhatsAppMapping => {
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
};

const WHATSAPP_KEYS = NOTICE_CATALOGUE.filter((e) => e.channels.includes('whatsapp'));
const V1_MAPPINGS: readonly PlatformWhatsAppMapping[] = WHATSAPP_KEYS.filter((e) => !LATER_KEYS.has(e.templateKey)).map(
  v1Of,
);
const LATER_V1_MAPPINGS: readonly PlatformWhatsAppMapping[] = WHATSAPP_KEYS.filter((e) =>
  LATER_KEYS.has(e.templateKey),
).map(v1Of);

/**
 * OQ-388 (R32): the receipt notices' `_v2` provider templates add the receipt link as a URL button (its variable is the receipt
 * id, the last path segment; never a number, ADR-0008). Loaded `pending`: dispatch keeps sending v1 until the provider approves
 * v2 (supersedingWhatsAppMapping). Appended after the v1 mappings (R1: pinned lists only grow at the end).
 */
const RECEIPT_V2_KEYS = [
  'receivables.receipt.issued',
  'receivables.receipt.provisional',
  'receivables.receipt.cancelled',
  'receivables.receipt.duplicate',
] as const;

export const PLATFORM_WHATSAPP_MAPPINGS: readonly PlatformWhatsAppMapping[] = [
  ...V1_MAPPINGS,
  ...RECEIPT_V2_KEYS.map((key): PlatformWhatsAppMapping => {
    const v1 = V1_MAPPINGS.find((m) => m.templateKey === key);
    if (!v1) throw new Error(`no v1 mapping for ${key}`);
    return {
      templateKey: key,
      providerTemplateName: v1.providerTemplateName.replace(/_v1$/, '_v2'),
      language: 'en',
      variables: [...v1.variables, 'receipt.link'],
      bodyPreview: `${v1.bodyPreview} [View receipt: button {{6}}]`,
      approvalStatus: 'pending',
    };
  }),
  // I7 slice 7 fix (R47): the auto-cancelled notice's v1 (migration 0142; the intake asks in-app only).
  ...LATER_V1_MAPPINGS,
  // I7 slice 7 fix (R46, OQ-421, OQ-433): the announcement's `_v2` adds the link as a URL button (its variable is the announcement
  // id, the last path segment). Loaded pending (migration 0141): until the provider approves it, WhatsApp is skipped
  // `template_not_approved` for announcements (the v1 without the link is never used for them).
  ((): PlatformWhatsAppMapping => {
    const v1 = V1_MAPPINGS.find((m) => m.templateKey === 'communications.announcement');
    if (!v1) throw new Error('no v1 mapping for communications.announcement');
    return {
      templateKey: v1.templateKey,
      providerTemplateName: 'ps_communications_announcement_v2',
      language: 'en',
      variables: [...v1.variables, 'announcement.link'],
      bodyPreview: `${v1.bodyPreview} [Read it: button {{4}}]`,
      approvalStatus: 'pending',
    };
  })(),
];
