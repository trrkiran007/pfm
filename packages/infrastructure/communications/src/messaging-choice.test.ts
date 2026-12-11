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
const base: MessagingConfig = { nodeEnv: 'production' };

describe('I7 slice 3 messaging adapter choice', () => {
  it('COM-01: development and test default to the fakes; production with nothing configured fails closed', () => {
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
