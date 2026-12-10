import { describe, expect, it } from 'vitest';
import {
  catalogueEntry,
  editTemplate,
  effectiveTemplates,
  maskEmail,
  renderTemplate,
  sampleValuesFor,
  validateWhatsAppMapping,
  type CatalogueEntry,
  type NotificationTemplate,
  type WhatsAppMapping,
} from './index';

/**
 * I7 slice 1 contract-tester gaps (COM-05, COM-15, OQ-334, OQ-331, I7.md "Privacy and observability"). Contract-tester gaps (I7 slice 1 review), placed by the fix pass (R13 / OQ-355). Origin:
 * packages/domain/communications/src/templates-gaps.test.ts. Each block names the mutant it kills (D1, D3, D9, D13 to D16).
 */
const ID = (n: number) => `0195f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const CTX = { timeZone: 'Asia/Kolkata' };
const entry = (key: string): CatalogueEntry => {
  const e = catalogueEntry(key);
  if (!e) throw new Error(`no catalogue entry ${key}`);
  return e;
};
const template = (over: Partial<NotificationTemplate> = {}): NotificationTemplate => ({
  id: ID(1),
  tenantId: null,
  propertyId: null,
  templateKey: 'booking.confirmed',
  channel: 'email',
  language: 'en',
  subject: 'Booking confirmed: {{booking.amenity}}',
  body: 'Hello {{recipient.name}}',
  whatsappTemplateId: null,
  version: 1,
  ...over,
});
const mapping = (over: Partial<WhatsAppMapping> = {}): WhatsAppMapping => ({
  id: ID(900),
  templateKey: 'booking.confirmed',
  providerTemplateName: 'ps_booking_confirmed_v1',
  language: 'en',
  variables: ['recipient.name'],
  bodyPreview: 'Hello {{1}}',
  approvalStatus: 'approved',
  version: 1,
  ...over,
});

describe('COM-05 HTML escaping covers every special character (mutant D1)', () => {
  it('COM-05: a single quote in a value or the template text is escaped as &#39; in the HTML email', () => {
    const r = renderTemplate(
      entry('booking.confirmed'),
      template({ body: "It's {{recipient.name}}" }),
      { ...sampleValuesFor(entry('booking.confirmed')), 'recipient.name': "O'Brien' onmouseover='x" },
      CTX,
    );
    expect(r.ok && r.value.channel === 'email' && r.value.html).toBe('It&#39;s O&#39;Brien&#39; onmouseover=&#39;x');
    // Every one of the five characters, once each, in a value.
    const all = renderTemplate(
      entry('booking.confirmed'),
      template({ body: '{{recipient.name}}' }),
      { ...sampleValuesFor(entry('booking.confirmed')), 'recipient.name': `&<>"'` },
      CTX,
    );
    expect(all.ok && all.value.channel === 'email' && all.value.html).toBe('&amp;&lt;&gt;&quot;&#39;');
  });
});

describe('OQ-334 a WhatsApp edit picks a mapping of the same language (mutant D3)', () => {
  it('OQ-334: an approved mapping of the key in another language is refused (VALIDATION_FAILED)', () => {
    const wa = template({ channel: 'whatsapp', subject: null, body: null, whatsappTemplateId: ID(900) });
    const hindi = mapping({ id: ID(902), language: 'hi', providerTemplateName: 'ps_booking_confirmed_hi_v1' });
    const r = editTemplate(entry('booking.confirmed'), wa, { whatsappTemplateId: ID(902) }, [hindi]);
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    expect(!r.ok && r.error.details?.[0]).toMatchObject({ field: 'whatsappTemplateId' });
  });
});

describe('OQ-331 a secret notice never gets a WhatsApp mapping, even if a channel list changes (mutant D9)', () => {
  it('OQ-331: validateWhatsAppMapping refuses a secret entry that lists whatsapp', () => {
    const secretWithWa: CatalogueEntry = { ...entry('identity.otp'), channels: ['email', 'whatsapp'] };
    const r = validateWhatsAppMapping(
      secretWithWa,
      mapping({ templateKey: 'identity.otp', variables: ['recipient.name'], bodyPreview: 'Hi {{1}}' }),
    );
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
  });
});

describe('COM-05 the override wins whatever the row order (mutant D13)', () => {
  it('COM-05: an override listed before its default is still the effective row', () => {
    const override = template({ id: ID(3), tenantId: ID(10), propertyId: ID(20), subject: 'Ours' });
    const def = template({ id: ID(1) });
    expect(effectiveTemplates([override, def]).map((t) => t.id)).toEqual([ID(3)]);
    expect(effectiveTemplates([def, override]).map((t) => t.id)).toEqual([ID(3)]);
  });
});

describe('COM-05 merge values of the wrong kind are refused (mutants D14, D15)', () => {
  it.each([
    ['a count from free text', 'communications.plan_limit_reached', 'usage.sent', 'ten thousand'],
    ['a negative count', 'communications.plan_limit_reached', 'usage.sent', -1],
    ['a fractional count', 'communications.plan_limit_reached', 'usage.sent', 1.5],
    ['a number under a text field', 'booking.confirmed', 'booking.amenity', 42],
    ['a bigint under a text field', 'booking.confirmed', 'booking.amenity', 42n],
  ] as const)('COM-05: %s is MERGE_VALUE_INVALID', (_, key, field, value) => {
    const e = entry(key);
    const r = renderTemplate(
      e,
      template({ templateKey: key, subject: 'x', body: `{{${field}}}` }),
      { ...sampleValuesFor(e), [field]: value },
      CTX,
    );
    expect(!r.ok && r.error.code).toBe('MERGE_VALUE_INVALID');
  });
});

describe('COM-07 masking never echoes a fragment of a malformed address (mutant D16)', () => {
  it.each(['a@', '@example.test', '', 'no-at-sign'])('COM-07: %j masks to dots only', (email) => {
    const masked = maskEmail(email);
    expect(masked).toBe('•••');
    expect(masked).not.toContain('undefined');
  });
});
