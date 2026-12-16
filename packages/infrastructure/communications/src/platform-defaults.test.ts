import {
  NOTICE_CATALOGUE,
  catalogueEntry,
  renderTemplate,
  renderWhatsApp,
  sampleValuesFor,
  validateTemplateContent,
  validateWhatsAppMapping,
} from '@propsquare/domain-communications';
import { describe, expect, it } from 'vitest';
import {
  FakeEmailChannel,
  FakeWhatsAppChannel,
  FakeWhatsAppTemplateDirectory,
  NotConfiguredEmailChannel,
  NotConfiguredWhatsAppChannel,
  NotConfiguredWhatsAppTemplateDirectory,
  NoRecordedConsent,
  PLATFORM_DEFAULT_TEMPLATES,
  PLATFORM_WHATSAPP_MAPPINGS,
} from './index';

/**
 * I7 slice 1 (COM-05, COM-15, NFR-15, OQ-334): the platform default texts (synthetic English, externalised here rather than in
 * code paths) cover every catalogue key and channel, each passes the save rules and renders with the sample data; every
 * WhatsApp key has a mapping whose variables are allowed fields of the key. The fake channels record what they would send and
 * the not-configured adapters fail closed (`not_configured`).
 */
const CTX = { timeZone: 'Asia/Kolkata' };

describe('COM-05 platform default templates', () => {
  it('COM-05: there is exactly one default per non-secret catalogue key, text channel and language en (R8 / OQ-350: the secret texts are domain constants)', () => {
    const want = NOTICE_CATALOGUE.filter((e) => !e.secret)
      .flatMap((e) => e.channels.filter((c) => c !== 'whatsapp').map((c) => `${e.templateKey}|${c}|en`))
      .sort();
    expect(PLATFORM_DEFAULT_TEMPLATES.map((t) => `${t.templateKey}|${t.channel}|${t.language}`).sort()).toEqual(want);
  });

  it.each(PLATFORM_DEFAULT_TEMPLATES.map((t) => [t.templateKey, t.channel, t] as const))(
    'COM-05 / NFR-15: the %s %s default passes the save rules and renders with sample data',
    (key, _channel, t) => {
      const entry = catalogueEntry(key);
      if (!entry) throw new Error(key);
      expect(validateTemplateContent(entry, t.channel, t).ok).toBe(true);
      const r = renderTemplate(entry, t, sampleValuesFor(entry), CTX);
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(JSON.stringify(r)).not.toContain('{{');
    },
  );
});

describe('COM-15 / OQ-334 platform WhatsApp mappings', () => {
  it('COM-15: every non-secret key has exactly one mapping (Touchbaze names are lower snake case, language en)', () => {
    const want = NOTICE_CATALOGUE.filter((e) => e.channels.includes('whatsapp'))
      .map((e) => e.templateKey)
      .sort();
    // A15 (R32 / OQ-388): each key has exactly one v1 mapping; the receipt keys add a pending v2 (the names stay unique).
    const v1 = PLATFORM_WHATSAPP_MAPPINGS.filter((m) => m.providerTemplateName.endsWith('_v1'));
    expect(v1.map((m) => m.templateKey).sort()).toEqual(want);
    expect(
      PLATFORM_WHATSAPP_MAPPINGS.filter((m) => !m.providerTemplateName.endsWith('_v1')).every(
        (m) => m.approvalStatus === 'pending',
      ),
    ).toBe(true);
    for (const m of PLATFORM_WHATSAPP_MAPPINGS) {
      expect(m.providerTemplateName).toMatch(/^[a-z0-9_]{1,512}$/);
      expect(m.language).toBe('en');
    }
    expect(new Set(PLATFORM_WHATSAPP_MAPPINGS.map((m) => m.providerTemplateName)).size).toBe(
      PLATFORM_WHATSAPP_MAPPINGS.length,
    );
  });

  it('COM-15: the fake provider holds some mappings unapproved (pending, paused), so the skip path is exercised', () => {
    const statuses = new Set(PLATFORM_WHATSAPP_MAPPINGS.map((m) => m.approvalStatus));
    expect(statuses.has('approved')).toBe(true);
    expect(PLATFORM_WHATSAPP_MAPPINGS.some((m) => m.approvalStatus !== 'approved')).toBe(true);
    expect(PLATFORM_WHATSAPP_MAPPINGS.find((m) => m.templateKey === 'booking.confirmed')?.approvalStatus).toBe(
      'approved',
    );
  });

  it.each(PLATFORM_WHATSAPP_MAPPINGS.map((m) => [m.templateKey, m] as const))(
    'COM-15: the %s mapping is valid and renders when approved',
    (key, m) => {
      const entry = catalogueEntry(key);
      if (!entry) throw new Error(key);
      expect(validateWhatsAppMapping(entry, m).ok).toBe(true);
      const r = renderWhatsApp(
        entry,
        { ...m, id: 'x', version: 1, approvalStatus: 'approved' },
        sampleValuesFor(entry),
        CTX,
      );
      expect(r.ok, JSON.stringify(r)).toBe(true);
    },
  );
});

describe('COM-01 / ADR-0018 fake and not-configured channel adapters', () => {
  it('COM-01: the fake email and WhatsApp channels record each message and answer a provider id; a failure can be armed', async () => {
    const email = new FakeEmailChannel();
    const r = await email.send({ clientReference: 'c1', to: 'a@example.test', subject: 's', text: 't', html: 'h' });
    expect(r).toMatchObject({ ok: true });
    expect(email.sent.map((m) => m.to)).toEqual(['a@example.test']);
    email.failNext('transient');
    expect(
      await email.send({ clientReference: 'c2', to: 'a@example.test', subject: 's', text: 't', html: 'h' }),
    ).toMatchObject({
      ok: false,
      failure: 'transient',
    });
    expect(email.sent).toHaveLength(1);
    const wa = new FakeWhatsAppChannel();
    await wa.send({
      clientReference: 'c3',
      to: '+919000000001',
      providerTemplateName: 'n',
      language: 'en',
      variables: [],
    });
    expect(wa.sent).toHaveLength(1);
  });

  it('COM-15: the fake directory answers the configured statuses; it can be made unavailable', async () => {
    const dir = new FakeWhatsAppTemplateDirectory([{ name: 'ps_x_v1', language: 'en', status: 'approved' }]);
    expect(await dir.list()).toEqual({
      ok: true,
      templates: [{ name: 'ps_x_v1', language: 'en', status: 'approved' }],
    });
    dir.set([{ name: 'ps_x_v1', language: 'en', status: 'paused' }]);
    expect(await dir.list()).toMatchObject({ ok: true, templates: [{ status: 'paused' }] });
    dir.unavailable(true);
    expect(await dir.list()).toEqual({ ok: false });
  });

  it('ADR-0018: an environment without a provider binds adapters that fail closed (not_configured), never a silent success', async () => {
    expect(
      await new NotConfiguredEmailChannel().send({
        clientReference: 'c',
        to: 'a@example.test',
        subject: 's',
        text: 't',
        html: 'h',
      }),
    ).toMatchObject({ ok: false, failure: 'not_configured' });
    expect(
      await new NotConfiguredWhatsAppChannel().send({
        clientReference: 'c',
        to: '+91',
        providerTemplateName: 'n',
        language: 'en',
        variables: [],
      }),
    ).toMatchObject({ ok: false, failure: 'not_configured' });
    expect(await new NotConfiguredWhatsAppTemplateDirectory().list()).toEqual({ ok: false });
  });
});

describe('OQ-355 WhatsApp consent until slice 2', () => {
  it('OQ-330 / OQ-355: NoRecordedConsent answers that nobody has consented, for any tenant and user', async () => {
    const c = new NoRecordedConsent();
    expect(await c.hasConsent('0195f3a0-0000-7000-8000-000000000001', '0195f3a0-0000-7000-8000-000000000002')).toBe(
      false,
    );
  });
});
