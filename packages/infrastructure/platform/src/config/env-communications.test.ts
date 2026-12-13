import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadEnv } from './env';

const BASE = { NODE_ENV: 'development', DATABASE_URL: 'postgres://a/b', REDIS_URL: 'redis://localhost:56379' };

describe('I7 slice 3 configuration for communications', () => {
  it('ADR-0018: the outbox relay drains the communications schema by default (message.queued.v1, the plan-limit alert)', () => {
    expect(loadEnv({ ...BASE }).OUTBOX_SCHEMAS).toContain('communications');
  });

  it('COM-01: the providers are optional choices; the settings are read as given, the port is a number', () => {
    const env = loadEnv({ ...BASE });
    expect(env.MESSAGING_EMAIL_PROVIDER).toBeUndefined();
    expect(env.MESSAGING_WHATSAPP_PROVIDER).toBeUndefined();
    expect(env.MESSAGING_PROVIDER_CONCURRENCY).toBe(4);
    const set = loadEnv({
      ...BASE,
      MESSAGING_EMAIL_PROVIDER: 'smtp',
      MESSAGING_WHATSAPP_PROVIDER: 'touchbaze',
      SMTP_HOST: 'smtp.example.test',
      SMTP_PORT: '2525',
      TOUCHBAZE_BASE_URL: 'https://touchbaze.example.test',
    });
    expect([set.MESSAGING_EMAIL_PROVIDER, set.MESSAGING_WHATSAPP_PROVIDER, set.SMTP_PORT]).toEqual([
      'smtp',
      'touchbaze',
      2525,
    ]);
    expect(() => loadEnv({ ...BASE, MESSAGING_EMAIL_PROVIDER: 'pigeon' })).toThrow();
  });

  it('BR-COM-04: the delivery sweep interval defaults to one minute', () => {
    expect(loadEnv({ ...BASE }).COMMUNICATIONS_SWEEP_INTERVAL_MS).toBe(60_000);
  });
});

describe('I7 slice 4 fix configuration of the messaging webhooks (R29 m6, R30 / OQ-376, OQ-377, OQ-378)', () => {
  it('OQ-378: TOUCHBAZE_WEBHOOK_SECRET_PREVIOUS is an optional string (a rotation)', () => {
    expect(loadEnv({ ...BASE }).TOUCHBAZE_WEBHOOK_SECRET_PREVIOUS).toBeUndefined();
    expect(
      loadEnv({ ...BASE, TOUCHBAZE_WEBHOOK_SECRET_PREVIOUS: 'synthetic-previous' }).TOUCHBAZE_WEBHOOK_SECRET_PREVIOUS,
    ).toBe('synthetic-previous');
  });

  it('OQ-377 / OQ-376: SES_SNS_ACCEPT_SIGNATURE_V1 and SES_OPEN_CLICK_TRACKING are true|false, unset by default (the config decides)', () => {
    const unset = loadEnv({ ...BASE });
    expect([unset.SES_SNS_ACCEPT_SIGNATURE_V1, unset.SES_OPEN_CLICK_TRACKING]).toEqual([undefined, undefined]);
    const set = loadEnv({ ...BASE, SES_SNS_ACCEPT_SIGNATURE_V1: 'false', SES_OPEN_CLICK_TRACKING: 'true' });
    expect([set.SES_SNS_ACCEPT_SIGNATURE_V1, set.SES_OPEN_CLICK_TRACKING]).toEqual([false, true]);
    expect(() => loadEnv({ ...BASE, SES_OPEN_CLICK_TRACKING: 'yes' })).toThrow();
  });

  it('OQ-377: NODE_TLS_REJECT_UNAUTHORIZED is read as given (the webhook config refuses 0 outside development and test)', () => {
    expect(loadEnv({ ...BASE, NODE_TLS_REJECT_UNAUTHORIZED: '0' }).NODE_TLS_REJECT_UNAUTHORIZED).toBe('0');
    expect(loadEnv({ ...BASE }).NODE_TLS_REJECT_UNAUTHORIZED).toBeUndefined();
  });

  it('OQ-376 / OQ-377 / OQ-378: env.example names the new settings (names only, no values)', () => {
    const example = readFileSync(resolve(__dirname, '../../../../../env.example'), 'utf8');
    for (const name of ['TOUCHBAZE_WEBHOOK_SECRET_PREVIOUS', 'SES_SNS_ACCEPT_SIGNATURE_V1', 'SES_OPEN_CLICK_TRACKING'])
      expect(example, name).toMatch(new RegExp(`^# ${name}=$`, 'm'));
  });
});

describe('I7 slice 5 fix configuration (R32 m7, OQ-389)', () => {
  it('m7: COMMUNICATIONS_DESTINATION_HMAC_KEY is optional and its version defaults to 1', () => {
    const env = loadEnv({ ...BASE });
    expect(env.COMMUNICATIONS_DESTINATION_HMAC_KEY).toBeUndefined();
    expect(env.COMMUNICATIONS_DESTINATION_HMAC_KEY_VERSION).toBe(1);
    expect(
      loadEnv({ ...BASE, COMMUNICATIONS_DESTINATION_HMAC_KEY_VERSION: '3' })
        .COMMUNICATIONS_DESTINATION_HMAC_KEY_VERSION,
    ).toBe(3);
    expect(() => loadEnv({ ...BASE, COMMUNICATIONS_DESTINATION_HMAC_KEY_VERSION: '0' })).toThrow();
  });

  it('OQ-389: MESSAGING_EMAIL_OTP_DISABLED is false unless set to true', () => {
    expect(loadEnv({ ...BASE }).MESSAGING_EMAIL_OTP_DISABLED).toBe(false);
    expect(loadEnv({ ...BASE, MESSAGING_EMAIL_OTP_DISABLED: 'true' }).MESSAGING_EMAIL_OTP_DISABLED).toBe(true);
    expect(() => loadEnv({ ...BASE, MESSAGING_EMAIL_OTP_DISABLED: 'yes' })).toThrow();
  });

  it('m7 / OQ-389: env.example names both settings (commented out; never a value)', () => {
    const text = readFileSync(resolve(__dirname, '../../../../../env.example'), 'utf8');
    expect(text).toMatch(/^# COMMUNICATIONS_DESTINATION_HMAC_KEY=$/m);
    expect(text).toMatch(/^# COMMUNICATIONS_DESTINATION_HMAC_KEY_VERSION=$/m);
    expect(text).toMatch(/^# MESSAGING_EMAIL_OTP_DISABLED=$/m);
  });
});
