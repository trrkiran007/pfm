import { describe, expect, it } from 'vitest';
import {
  FakeEmailChannel,
  FakeWhatsAppChannel,
  NotConfiguredEmailChannel,
  NotConfiguredWhatsAppChannel,
} from './channels';
import { messagingChannels, type MessagingConfig } from './messaging-choice';
import { SesEmailChannel, SmtpEmailChannel, TouchbazeWhatsAppChannel } from './providers';

/**
 * I7 slice 3 (COM-01, COM-15, ADR-0018, OQ-367): the worker's email and WhatsApp adapters are chosen by configuration. The fakes
 * are the default only in development and test and are refused elsewhere; a deployed environment with no provider configured
 * fails closed (`not_configured`, the message fails with that code). Credentials come from the configuration (the vault in a
 * deployed environment), never from code; a provider chosen without its settings refuses to start.
 */
const SYNTHETIC = 'synthetic-not-a-real-value';
// A15 (R25 m5, owner ruling 2026-12-12): outside development and test each provider must be chosen explicitly, so the shared
// production configuration names `none` for both; a test then picks the one provider it is about.
const base: MessagingConfig = { nodeEnv: 'production', emailProvider: 'none', whatsappProvider: 'none' };

describe('I7 slice 3 messaging adapter choice', () => {
  it('COM-01: development and test default to the fakes; production with `none` chosen fails closed', () => {
    for (const nodeEnv of ['development', 'test']) {
      const c = messagingChannels({ nodeEnv });
      expect(c.email).toBeInstanceOf(FakeEmailChannel);
      expect(c.whatsapp).toBeInstanceOf(FakeWhatsAppChannel);
    }
    const prod = messagingChannels(base);
    expect(prod.email).toBeInstanceOf(NotConfiguredEmailChannel);
    expect(prod.whatsapp).toBeInstanceOf(NotConfiguredWhatsAppChannel);
  });

  it('COM-01: the fakes are refused outside development and test', () => {
    expect(() => messagingChannels({ ...base, emailProvider: 'fake' })).toThrow(/refused outside development and test/);
    expect(() => messagingChannels({ ...base, whatsappProvider: 'fake' })).toThrow(
      /refused outside development and test/,
    );
  });

  it('COM-15: SES, SMTP and Touchbaze are bound from their settings (wrapped by the per-provider concurrency limit)', () => {
    const ses = messagingChannels({
      ...base,
      emailProvider: 'ses',
      ses: { region: 'ap-south-1', from: 'notices@example.test', accessKeyId: SYNTHETIC, secretAccessKey: SYNTHETIC },
    });
    expect(ses.email).toBeInstanceOf(SesEmailChannel);
    const smtp = messagingChannels({
      ...base,
      emailProvider: 'smtp',
      smtp: { host: 'smtp.example.test', port: 587, from: 'notices@example.test', heloName: 'worker.example.test' },
    });
    expect(smtp.email).toBeInstanceOf(SmtpEmailChannel);
    const tb = messagingChannels({
      ...base,
      whatsappProvider: 'touchbaze',
      touchbaze: { baseUrl: 'https://touchbaze.example.test', apiKey: SYNTHETIC },
    });
    expect(tb.whatsapp).toBeInstanceOf(TouchbazeWhatsAppChannel);
  });

  it('COM-15: a provider chosen without its settings refuses to start and names the missing setting only', () => {
    expect(() => messagingChannels({ ...base, emailProvider: 'ses' })).toThrow(/SES_REGION/);
    expect(() =>
      messagingChannels({ ...base, emailProvider: 'ses', ses: { region: 'ap-south-1', from: 'notices@example.test' } }),
    ).toThrow(/SES_ACCESS_KEY_ID/);
    expect(() => messagingChannels({ ...base, emailProvider: 'smtp' })).toThrow(/SMTP_HOST/);
    expect(() => messagingChannels({ ...base, whatsappProvider: 'touchbaze' })).toThrow(/TOUCHBAZE_BASE_URL/);
    try {
      messagingChannels({
        ...base,
        whatsappProvider: 'touchbaze',
        touchbaze: { baseUrl: 'https://touchbaze.example.test' },
      });
    } catch (e) {
      expect(String(e)).not.toContain(SYNTHETIC);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// I7 slice 3 contract-tester additions (append to packages/infrastructure/communications/src/messaging-choice.test.ts).
// ---------------------------------------------------------------------------------------------------------------------------

describe('I7 slice 3 messaging adapter choice (contract-tester additions)', () => {
  it('COM-01 / ADR-0018 / R25 m5: every deployed environment (staging, uat, preview, an unset NODE_ENV) refuses to start without an explicit provider, fails closed on `none`, and never takes the fakes', () => {
    for (const nodeEnv of ['staging', 'uat', 'preview', '']) {
      expect(() => messagingChannels({ nodeEnv }), nodeEnv).toThrow(/MESSAGING_EMAIL_PROVIDER/);
      expect(() => messagingChannels({ nodeEnv, emailProvider: 'none' }), nodeEnv).toThrow(
        /MESSAGING_WHATSAPP_PROVIDER/,
      );
      const c = messagingChannels({ nodeEnv, emailProvider: 'none', whatsappProvider: 'none' });
      expect(c.email, nodeEnv).toBeInstanceOf(NotConfiguredEmailChannel);
      expect(c.whatsapp, nodeEnv).toBeInstanceOf(NotConfiguredWhatsAppChannel);
      expect(() => messagingChannels({ nodeEnv, emailProvider: 'fake', whatsappProvider: 'none' }), nodeEnv).toThrow(
        /refused/,
      );
    }
  });

  it('COM-15: every credential is required: SES without its secret, Touchbaze without its API key refuse to start, naming the setting only', () => {
    expect(() =>
      messagingChannels({
        ...base,
        emailProvider: 'ses',
        ses: { region: 'ap-south-1', from: 'notices@example.test', accessKeyId: SYNTHETIC },
      }),
    ).toThrow(/SES_SECRET_ACCESS_KEY/);
    expect(() =>
      messagingChannels({
        ...base,
        whatsappProvider: 'touchbaze',
        touchbaze: { baseUrl: 'https://touchbaze.example.test' },
      }),
    ).toThrow(/TOUCHBAZE_API_KEY/);
    expect(() =>
      messagingChannels({
        ...base,
        whatsappProvider: 'touchbaze',
        touchbaze: { baseUrl: 'https://touchbaze.example.test', apiKey: '' },
      }),
    ).toThrow(/TOUCHBAZE_API_KEY/);
  });

  it('ADR-0018: each real provider is wrapped by the per-provider concurrency limit (send is the limiter own property)', () => {
    const own = (c: object) => Object.prototype.hasOwnProperty.call(c, 'send');
    const ses = messagingChannels({
      ...base,
      emailProvider: 'ses',
      ses: { region: 'ap-south-1', from: 'notices@example.test', accessKeyId: SYNTHETIC, secretAccessKey: SYNTHETIC },
    });
    const smtp = messagingChannels({
      ...base,
      emailProvider: 'smtp',
      smtp: { host: 'smtp.example.test', from: 'notices@example.test', heloName: 'worker.example.test' },
    });
    const tb = messagingChannels({
      ...base,
      whatsappProvider: 'touchbaze',
      touchbaze: { baseUrl: 'https://touchbaze.example.test', apiKey: SYNTHETIC },
    });
    expect([own(ses.email), own(smtp.email), own(tb.whatsapp)]).toEqual([true, true, true]);
  });

  it('NFR-07 / CLAUDE.md section 11: SMTP outside development and test requires TLS (STARTTLS is not optional)', () => {
    const cfgOf = (nodeEnv: string) =>
      (
        messagingChannels({
          nodeEnv,
          whatsappProvider: 'none',
          emailProvider: 'smtp',
          smtp: { host: 'smtp.example.test', from: 'notices@example.test', heloName: 'worker.example.test' },
        }).email as unknown as { c: { requireTls: boolean; port: number } }
      ).c;
    expect(cfgOf('production')).toMatchObject({ requireTls: true, port: 587 });
    expect(cfgOf('development').requireTls).toBe(false);
  });
});

describe('R25 m5 explicit providers outside development and test', () => {
  it('R25 m5: production without MESSAGING_EMAIL_PROVIDER or MESSAGING_WHATSAPP_PROVIDER refuses to start, naming the setting only', () => {
    expect(() => messagingChannels({ nodeEnv: 'production', whatsappProvider: 'none' })).toThrow(
      /MESSAGING_EMAIL_PROVIDER must be set/,
    );
    expect(() => messagingChannels({ nodeEnv: 'production', emailProvider: 'none' })).toThrow(
      /MESSAGING_WHATSAPP_PROVIDER must be set/,
    );
    // Development and test still default to the fakes.
    expect(messagingChannels({ nodeEnv: 'test' }).email).toBeInstanceOf(FakeEmailChannel);
  });
});
