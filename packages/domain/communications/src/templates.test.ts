import { describe, expect, it } from 'vitest';
import {
  COMMON_MERGE_FIELDS,
  MERGE_FIELDS,
  NOTICE_CATALOGUE,
  NotificationTypes,
  SAMPLE_MERGE_VALUES,
  WhatsAppApprovalStatuses,
  allowedMergeFields,
  catalogueEntry,
  editTemplate,
  effectiveTemplates,
  formatInstantDmyHm,
  formatLocalDateDmy,
  formatPaiseInr,
  isOfferedTo,
  maskEmail,
  maskPhone,
  parseMergeFields,
  renderTemplate,
  renderWhatsApp,
  sampleValuesFor,
  validateTemplateContent,
  validateWhatsAppMapping,
  whatsAppSkipReason,
  type CatalogueEntry,
  type NotificationTemplate,
  type WhatsAppMapping,
} from './index';

/**
 * I7 slice 1 (COM-05, COM-08, COM-15, OQ-319, OQ-322, OQ-334, ADR-0008, NFR-15): the notice catalogue, the merge-field
 * allowlist per template key, the pure renderer (Indian money grouping from paise, DD-MM-YYYY dates, HTML escaping, header-safe
 * subjects), the WhatsApp mapping rules (only an approved mapping is ever used) and masking. No clock, randomness or I/O.
 */
const ID = (n: number) => `0195f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const entry = (key: string): CatalogueEntry => {
  const e = catalogueEntry(key);
  if (!e) throw new Error(`no catalogue entry ${key}`);
  return e;
};
const CTX = { timeZone: 'Asia/Kolkata' };

const mapping = (over: Partial<WhatsAppMapping> = {}): WhatsAppMapping => ({
  id: ID(900),
  templateKey: 'booking.confirmed',
  providerTemplateName: 'ps_booking_confirmed_v1',
  language: 'en',
  variables: ['recipient.name', 'booking.amenity', 'booking.start'],
  bodyPreview: 'Hello {{1}}, your booking of {{2}} on {{3}} is confirmed.',
  approvalStatus: 'approved',
  version: 1,
  ...over,
});

const template = (over: Partial<NotificationTemplate> = {}): NotificationTemplate => ({
  id: ID(1),
  tenantId: null,
  propertyId: null,
  templateKey: 'booking.confirmed',
  channel: 'email',
  language: 'en',
  subject: 'Booking confirmed: {{booking.amenity}}',
  body: 'Hello {{recipient.name}},\nyour booking of {{booking.amenity}} on {{booking.start}} is confirmed.',
  whatsappTemplateId: null,
  version: 1,
  ...over,
});

describe('COM-05 the notice catalogue (I7.md "Notice catalogue")', () => {
  it('COM-05: every key of the plan catalogue (and the existing booking.pending_approval notice) is present once', () => {
    const keys = NOTICE_CATALOGUE.map((e) => e.templateKey);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toEqual(
      expect.arrayContaining([
        'identity.invitation',
        'identity.otp',
        'receivables.invoice.issued',
        'receivables.receipt.issued',
        'receivables.receipt.provisional',
        'receivables.receipt.cancelled',
        'receivables.receipt.duplicate',
        'receivables.payment.paid-meanwhile',
        'receivables.payment.failed',
        'receivables.cheque.bounced',
        'receivables.payment.reversed',
        'receivables.dues.reminder',
        'booking.confirmed',
        'booking.approved',
        'booking.pending_approval',
        'booking.reminder',
        'booking.cancelled',
        'booking.cancelled.property',
        'booking.rejected',
        'booking.rejected.not_decided_before_start',
        'booking.payment_unplaced',
        'booking.refund_credited',
        'booking.deposit_released',
        'booking.deposit_forfeited',
        'staff.booking.approval_needed',
        'staff.invoice_run.awaiting_approval',
        'staff.invoice_run.posted',
        'staff.invoice_run.failed',
        'staff.payment.confirmation_needed',
        'staff.payment.reversal_requested',
        'staff.booking.payment_reversed',
        'communications.announcement',
        'communications.plan_limit_reached',
      ]),
    );
    // A15 (R47, I7 slice 7 fix): the author's auto-cancelled announcement notice is appended (34).
    expect(keys).toHaveLength(34);
  });

  it('COM-05: each key belongs to exactly one notification type of the list (the OTP is not a notice type)', () => {
    for (const e of NOTICE_CATALOGUE) {
      if (e.templateKey === 'identity.otp') expect(e.notificationType).toBeNull();
      else expect(NotificationTypes).toContain(e.notificationType);
    }
    expect(entry('receivables.invoice.issued').notificationType).toBe('invoice_posted');
    expect(entry('receivables.receipt.duplicate').notificationType).toBe('payment_received');
    expect(entry('receivables.cheque.bounced').notificationType).toBe('payment_failed');
    expect(entry('booking.deposit_released').notificationType).toBe('booking_money');
    expect(entry('staff.invoice_run.awaiting_approval').notificationType).toBe('approval_needed');
    expect(entry('staff.invoice_run.posted').notificationType).toBe('staff_operational');
    expect(entry('communications.plan_limit_reached').notificationType).toBe('staff_operational');
  });

  it('OQ-331: the invitation and the OTP carry a secret, go by email only and are never offered to a property', () => {
    for (const key of ['identity.invitation', 'identity.otp']) {
      expect(entry(key).secret).toBe(true);
      expect(entry(key).channels).toEqual(['email']);
      expect(isOfferedTo(entry(key), [...NotificationTypes])).toBe(false);
    }
    for (const e of NOTICE_CATALOGUE.filter((x) => !x.secret))
      expect(e.channels).toEqual(['in_app', 'email', 'whatsapp']);
  });

  it('COM-08: a key is offered only when its type is in the property template notificationTypes', () => {
    const i6Types = ['invoice_posted', 'payment_received', 'booking_confirmed', 'announcement'];
    expect(isOfferedTo(entry('receivables.invoice.issued'), i6Types)).toBe(true);
    expect(isOfferedTo(entry('booking.deposit_released'), i6Types)).toBe(false);
    expect(isOfferedTo(entry('staff.invoice_run.posted'), i6Types)).toBe(false);
    expect(isOfferedTo(entry('booking.deposit_released'), [...i6Types, 'booking_money'])).toBe(true);
  });

  it('COM-05: an unknown key has no entry', () => {
    expect(catalogueEntry('booking.unknown')).toBeUndefined();
  });
});

describe('COM-05 merge fields: an allowlist per template key', () => {
  it('COM-05: every field of every key is a registered field, and every common field is allowed on every key', () => {
    for (const e of NOTICE_CATALOGUE) {
      const allowed = allowedMergeFields(e);
      for (const f of allowed) expect(Object.keys(MERGE_FIELDS)).toContain(f);
      for (const f of COMMON_MERGE_FIELDS) expect(allowed).toContain(f);
    }
  });

  it('OQ-331: secret fields (the OTP code, the invitation link) are allowed only on their secret keys', () => {
    const secretFields = Object.entries(MERGE_FIELDS)
      .filter(([, kind]) => kind === 'secret')
      .map(([name]) => name);
    expect(secretFields.sort()).toEqual(['invitation.link', 'otp.code']);
    for (const e of NOTICE_CATALOGUE.filter((x) => !x.secret))
      for (const f of secretFields) expect(allowedMergeFields(e)).not.toContain(f);
    expect(allowedMergeFields(entry('identity.otp'))).toContain('otp.code');
  });

  it('ADR-0008 / OQ-322: links are built from ids; the receipt key links the receipt, never a number', () => {
    expect(allowedMergeFields(entry('receivables.receipt.issued'))).toEqual(
      expect.arrayContaining(['receipt.number', 'receipt.link', 'receipt.amount']),
    );
    expect(MERGE_FIELDS['receipt.link']).toBe('link');
    expect(MERGE_FIELDS['receipt.number']).toBe('text');
    expect(String(SAMPLE_MERGE_VALUES['receipt.link'])).toMatch(
      /\/me\/receipts\/[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    for (const [name, kind] of Object.entries(MERGE_FIELDS)) {
      if (kind !== 'link') continue;
      expect(String(SAMPLE_MERGE_VALUES[name]), name).not.toMatch(/[A-Z]{2,}-?\d|\/\d+$/);
    }
  });

  it('COM-05: the sample data covers every allowed field of every key and is synthetic (example domains only)', () => {
    for (const e of NOTICE_CATALOGUE) {
      const values = sampleValuesFor(e);
      for (const f of allowedMergeFields(e)) expect(values[f], `${e.templateKey} ${f}`).not.toBeUndefined();
    }
    for (const [name, v] of Object.entries(SAMPLE_MERGE_VALUES)) {
      if (MERGE_FIELDS[name] === 'link') expect(String(v)).toMatch(/^https:\/\/app\.propsquare\.test\//);
    }
  });

  it('COM-05: parseMergeFields lists the placeholders, spaces inside the braces allowed', () => {
    expect(parseMergeFields('Hi {{recipient.name}}, {{ booking.amenity }}!')).toEqual({
      ok: true,
      value: ['recipient.name', 'booking.amenity'],
    });
    expect(parseMergeFields('no fields at all')).toEqual({ ok: true, value: [] });
  });

  it.each([
    ['an unclosed placeholder', 'Hi {{recipient.name'],
    ['a stray closing brace pair', 'Hi recipient.name}}'],
    ['an empty placeholder', 'Hi {{}}'],
    ['a name without a dot', 'Hi {{name}}'],
    ['a name with a dash', 'Hi {{recipient-name}}'],
    ['a nested placeholder', 'Hi {{ {{recipient.name}} }}'],
    ['a triple brace', 'Hi {{{recipient.name}}}'],
  ])('COM-05: %s is a malformed placeholder (400 VALIDATION_FAILED)', (_, text) => {
    const r = parseMergeFields(text);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
  });
});

describe('COM-05 template content validation at save', () => {
  const booking = () => entry('booking.confirmed');

  it('COM-05: an email needs a subject and a body using only allowed fields', () => {
    const r = validateTemplateContent(booking(), 'email', {
      subject: 'Booked {{booking.amenity}}',
      body: 'Hi {{recipient.name}}',
    });
    expect(r).toEqual({ ok: true, value: { subject: 'Booked {{booking.amenity}}', body: 'Hi {{recipient.name}}' } });
  });

  it('COM-05: an unknown merge field is refused with TEMPLATE_MERGE_FIELD_UNKNOWN naming it (422)', () => {
    const r = validateTemplateContent(booking(), 'email', { subject: 'Hi', body: 'Total {{invoice.total}}' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe('TEMPLATE_MERGE_FIELD_UNKNOWN');
    expect(r.error.details).toEqual([{ field: 'body', mergeField: 'invoice.total' }]);
  });

  it('COM-05: a field registered for another key is unknown on this key; a made-up field likewise', () => {
    for (const f of ['payment.amount', 'otp.code', 'member.secret', 'recipient.mobile', 'recipient.email']) {
      const r = validateTemplateContent(booking(), 'in_app', { subject: 'x', body: `{{${f}}}` });
      expect(r.ok && f).toBe(false);
    }
  });

  it('COM-05: an unknown field in the subject is named with field subject', () => {
    const r = validateTemplateContent(booking(), 'email', { subject: '{{unit.price}}', body: 'x' });
    expect(!r.ok && r.error.details).toEqual([{ field: 'subject', mergeField: 'unit.price' }]);
  });

  it('COM-05: a malformed placeholder is a validation failure (400), not an unknown field', () => {
    const r = validateTemplateContent(booking(), 'email', { subject: 'x', body: 'Hi {{recipient.name' });
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
  });

  it.each([
    ['email without a subject', 'email', { subject: null, body: 'x' }, 'subject'],
    ['in-app without a title', 'in_app', { subject: '  ', body: 'x' }, 'subject'],
    ['an empty body', 'email', { subject: 'x', body: '   ' }, 'body'],
    ['a subject over 200 characters', 'email', { subject: 'x'.repeat(201), body: 'x' }, 'subject'],
    ['a subject with a line break (header injection)', 'email', { subject: 'a\nBcc: b', body: 'x' }, 'subject'],
    ['an email body over 5000 characters', 'email', { subject: 'x', body: 'y'.repeat(5001) }, 'body'],
    ['an in-app body over 1000 characters', 'in_app', { subject: 'x', body: 'y'.repeat(1001) }, 'body'],
  ] as const)('COM-05: %s is refused (VALIDATION_FAILED on %s)', (_, channel, content, field) => {
    const r = validateTemplateContent(booking(), channel, content);
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    expect(!r.ok && r.error.details?.[0]?.field).toBe(field);
  });

  it('OQ-334: WhatsApp text is never edited per property (a mapping is chosen instead)', () => {
    const r = validateTemplateContent(booking(), 'whatsapp', { subject: null, body: 'x' });
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
  });

  it('COM-05: a channel the key does not offer is refused', () => {
    const r = validateTemplateContent(entry('identity.otp'), 'in_app', { subject: 'x', body: 'y' });
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
  });
});

describe('COM-05 / NFR-15 rendering', () => {
  it('NFR-15: money is Indian-grouped rupees from integer paise, never floating point', () => {
    expect(formatPaiseInr(12345678n)).toBe('₹1,23,456.78');
    expect(formatPaiseInr(100000000n)).toBe('₹10,00,000.00');
    expect(formatPaiseInr(99999n)).toBe('₹999.99');
    expect(formatPaiseInr(5n)).toBe('₹0.05');
    expect(formatPaiseInr(0n)).toBe('₹0.00');
    expect(formatPaiseInr(-150n)).toBe('-₹1.50');
    expect(formatPaiseInr(9223372036854775807n)).toBe('₹92,23,37,20,36,85,47,758.07');
  });

  it('NFR-15: dates are DD-MM-YYYY; instants are DD-MM-YYYY HH:mm in the property timezone', () => {
    expect(formatLocalDateDmy('2026-03-01')).toBe('01-03-2026');
    expect(formatInstantDmyHm('2026-12-10T04:30:00.000Z', 'Asia/Kolkata')).toBe('10-12-2026 10:00');
    expect(formatInstantDmyHm('2026-12-31T19:00:00.000Z', 'Asia/Kolkata')).toBe('01-01-2027 00:30');
  });

  it('COM-05: an email renders subject, plain text and HTML with every value and the template text escaped', () => {
    const r = renderTemplate(
      entry('booking.confirmed'),
      template({ body: 'Hi {{recipient.name}} <b>&</b>\n{{booking.amenity}} at {{booking.start}}' }),
      {
        ...sampleValuesFor(entry('booking.confirmed')),
        'recipient.name': '<script>alert(1)</script>',
        'booking.amenity': 'Pool & "Spa"',
        'booking.start': '2026-12-10T04:30:00.000Z',
      },
      CTX,
    );
    expect(r.ok).toBe(true);
    if (!r.ok || r.value.channel !== 'email') return;
    expect(r.value.subject).toBe('Booking confirmed: Pool & "Spa"');
    expect(r.value.text).toBe('Hi <script>alert(1)</script> <b>&</b>\nPool & "Spa" at 10-12-2026 10:00');
    expect(r.value.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt; &lt;b&gt;&amp;&lt;/b&gt;<br>');
    expect(r.value.html).toContain('Pool &amp; &quot;Spa&quot;');
    expect(r.value.html).not.toContain('<script>');
  });

  it('COM-05: a value with a line break never breaks the subject line (header-safe)', () => {
    const r = renderTemplate(
      entry('booking.confirmed'),
      template(),
      { ...sampleValuesFor(entry('booking.confirmed')), 'booking.amenity': 'Pool\r\nBcc: x@example.test' },
      CTX,
    );
    expect(r.ok && r.value.channel === 'email' && r.value.subject).toBe('Booking confirmed: Pool Bcc: x@example.test');
  });

  it('COM-05: in-app renders a title and a body (plain text; the client escapes)', () => {
    const r = renderTemplate(
      entry('receivables.invoice.issued'),
      template({
        templateKey: 'receivables.invoice.issued',
        channel: 'in_app',
        subject: 'Invoice {{invoice.number}}',
        body: 'Total {{invoice.total}} due {{invoice.dueDate}}',
      }),
      {
        ...sampleValuesFor(entry('receivables.invoice.issued')),
        'invoice.number': 'GM/2026-27/000123',
        'invoice.total': '12345678',
        'invoice.dueDate': '2026-12-15',
      },
      CTX,
    );
    expect(r).toEqual({
      ok: true,
      value: { channel: 'in_app', title: 'Invoice GM/2026-27/000123', body: 'Total ₹1,23,456.78 due 15-12-2026' },
    });
  });

  it('COM-05: a field used by the template without a value is MERGE_VALUE_MISSING (never rendered blank)', () => {
    const r = renderTemplate(entry('booking.confirmed'), template(), { 'recipient.name': 'A' }, CTX);
    expect(!r.ok && r.error.code).toBe('MERGE_VALUE_MISSING');
  });

  it('COM-05: a stored text with a field outside the allowlist is refused at render too', () => {
    const r = renderTemplate(
      entry('booking.confirmed'),
      template({ body: '{{invoice.total}}' }),
      sampleValuesFor(entry('receivables.invoice.issued')),
      CTX,
    );
    expect(!r.ok && r.error.code).toBe('TEMPLATE_MERGE_FIELD_UNKNOWN');
  });

  it.each([
    ['money', 'invoice.total', '12.5'],
    ['money', 'invoice.total', 'abc'],
    ['date', 'invoice.dueDate', '2026-02-31'],
    ['datetime', 'booking.start', 'yesterday'],
  ])('COM-05: a %s value of the wrong shape is refused (%s = %s)', (_, field, value) => {
    const key = field.startsWith('invoice') ? 'receivables.invoice.issued' : 'booking.confirmed';
    const r = renderTemplate(
      entry(key),
      template({ templateKey: key, subject: 'x', body: `{{${field}}}` }),
      { ...sampleValuesFor(entry(key)), [field]: value },
      CTX,
    );
    expect(!r.ok && r.error.code).toBe('MERGE_VALUE_INVALID');
  });
});

describe('COM-05 every catalogue key renders per channel with sample data', () => {
  const plainBody = (e: CatalogueEntry) =>
    allowedMergeFields(e)
      .map((f) => `${f}={{${f}}}`)
      .join('\n');
  it.each(
    NOTICE_CATALOGUE.flatMap((e) => e.channels.filter((c) => c !== 'whatsapp').map((c) => [e.templateKey, c] as const)),
  )('COM-05: %s renders on %s with every allowed field filled from the sample data', (key, channel) => {
    const e = entry(key);
    const r = renderTemplate(
      e,
      template({ templateKey: key, channel, subject: `Notice {{property.name}}`, body: plainBody(e) }),
      sampleValuesFor(e),
      CTX,
    );
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const text = r.ok
      ? r.value.channel === 'email'
        ? r.value.text
        : r.value.channel === 'in_app'
          ? r.value.body
          : ''
      : '';
    expect(text).not.toContain('{{');
  });
});

describe('COM-15 / OQ-334 WhatsApp mappings', () => {
  it('COM-15: the approval statuses are pending, approved, rejected and paused', () => {
    expect([...WhatsAppApprovalStatuses]).toEqual(['pending', 'approved', 'rejected', 'paused']);
  });

  it('OQ-334: only an approved mapping is usable; any other status is the skip reason template_not_approved', () => {
    expect(whatsAppSkipReason(mapping())).toBeNull();
    for (const s of ['pending', 'rejected', 'paused'] as const)
      expect(whatsAppSkipReason(mapping({ approvalStatus: s }))).toBe('template_not_approved');
  });

  it('OQ-334: an unapproved mapping never renders (TEMPLATE_NOT_APPROVED)', () => {
    const r = renderWhatsApp(
      entry('booking.confirmed'),
      mapping({ approvalStatus: 'paused' }),
      sampleValuesFor(entry('booking.confirmed')),
      CTX,
    );
    expect(!r.ok && r.error.code).toBe('TEMPLATE_NOT_APPROVED');
  });

  it('COM-15: an approved mapping renders its ordered variables (single-line) and the preview text', () => {
    const r = renderWhatsApp(
      entry('booking.confirmed'),
      mapping(),
      {
        ...sampleValuesFor(entry('booking.confirmed')),
        'recipient.name': 'Asha\n  Example',
        'booking.amenity': 'Pool',
        'booking.start': '2026-12-10T04:30:00.000Z',
      },
      CTX,
    );
    expect(r).toEqual({
      ok: true,
      value: {
        channel: 'whatsapp',
        providerTemplateName: 'ps_booking_confirmed_v1',
        language: 'en',
        variables: ['Asha Example', 'Pool', '10-12-2026 10:00'],
        preview: 'Hello Asha Example, your booking of Pool on 10-12-2026 10:00 is confirmed.',
      },
    });
  });

  it('COM-15: a mapping of another key is never used for this key', () => {
    const r = renderWhatsApp(entry('booking.reminder'), mapping(), sampleValuesFor(entry('booking.reminder')), CTX);
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
  });

  it('COM-15: a mapping variable must be an allowed field of its key, and the preview placeholders must be {{1}}..{{n}}', () => {
    expect(validateWhatsAppMapping(entry('booking.confirmed'), mapping()).ok).toBe(true);
    const unknown = validateWhatsAppMapping(entry('booking.confirmed'), mapping({ variables: ['invoice.total'] }));
    expect(!unknown.ok && unknown.error.code).toBe('TEMPLATE_MERGE_FIELD_UNKNOWN');
    const gap = validateWhatsAppMapping(entry('booking.confirmed'), mapping({ bodyPreview: 'Hi {{1}} {{3}}' }));
    expect(!gap.ok && gap.error.code).toBe('VALIDATION_FAILED');
    const secret = validateWhatsAppMapping(entry('identity.otp'), mapping({ templateKey: 'identity.otp' }));
    expect(!secret.ok && secret.error.code).toBe('VALIDATION_FAILED');
  });
});

describe('COM-05 platform defaults and per-property overrides', () => {
  const def = (over: Partial<NotificationTemplate>) => template(over);
  const TENANT = ID(10);
  const PROPERTY = ID(20);

  it('COM-05: the effective set is the platform default unless the property overrides that key, channel and language', () => {
    const rows = [
      def({ id: ID(1) }),
      def({ id: ID(2), channel: 'in_app' }),
      def({ id: ID(3), tenantId: TENANT, propertyId: PROPERTY, subject: 'Ours' }),
    ];
    const effective = effectiveTemplates(rows);
    expect(effective.map((t) => t.id).sort()).toEqual([ID(2), ID(3)]);
  });

  it('COM-05: editing a default yields the override content; editing an override yields the new content', () => {
    const r = editTemplate(entry('booking.confirmed'), def({}), { subject: 'New {{booking.amenity}}', body: 'Body' });
    expect(r).toEqual({
      ok: true,
      value: { subject: 'New {{booking.amenity}}', body: 'Body', whatsappTemplateId: null },
    });
    const partial = editTemplate(entry('booking.confirmed'), def({}), { body: 'Only body' });
    expect(partial.ok && partial.value.subject).toBe('Booking confirmed: {{booking.amenity}}');
  });

  it('OQ-334: a WhatsApp edit chooses an approved mapping of the same key and language; text is refused', () => {
    const wa = def({ channel: 'whatsapp', subject: null, body: null, whatsappTemplateId: ID(900) });
    const other = mapping({ id: ID(901), providerTemplateName: 'ps_booking_confirmed_v2' });
    expect(editTemplate(entry('booking.confirmed'), wa, { whatsappTemplateId: ID(901) }, [other])).toEqual({
      ok: true,
      value: { subject: null, body: null, whatsappTemplateId: ID(901) },
    });
    const paused = editTemplate(entry('booking.confirmed'), wa, { whatsappTemplateId: ID(901) }, [
      { ...other, approvalStatus: 'paused' },
    ]);
    expect(!paused.ok && paused.error.code).toBe('TEMPLATE_NOT_APPROVED');
    const foreign = editTemplate(entry('booking.confirmed'), wa, { whatsappTemplateId: ID(901) }, [
      { ...other, templateKey: 'booking.reminder' },
    ]);
    expect(!foreign.ok && foreign.error.code).toBe('VALIDATION_FAILED');
    const missing = editTemplate(entry('booking.confirmed'), wa, { whatsappTemplateId: ID(999) }, [other]);
    expect(!missing.ok && missing.error.code).toBe('VALIDATION_FAILED');
    const text = editTemplate(entry('booking.confirmed'), wa, { body: 'free text' }, [other]);
    expect(!text.ok && text.error.code).toBe('VALIDATION_FAILED');
  });

  it('COM-05: an email or in-app edit naming a WhatsApp mapping is refused', () => {
    const r = editTemplate(entry('booking.confirmed'), def({}), { whatsappTemplateId: ID(900) }, [mapping()]);
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
  });
});

describe('Privacy: masked destinations (I7.md "Privacy and observability")', () => {
  it('COM-07: an email keeps its first letter, the domain first letter and the top-level label', () => {
    expect(maskEmail('asha.rao@example.test')).toBe('a•••@e•••.test');
    expect(maskEmail('x@mail.example.co.test')).toBe('x•••@m•••.test');
    expect(maskEmail('not-an-email')).toBe('•••');
  });

  it('COM-07: a phone number keeps its last four digits only', () => {
    expect(maskPhone('+919000001234')).toBe('••••1234');
    expect(maskPhone('12')).toBe('••••');
  });
});
