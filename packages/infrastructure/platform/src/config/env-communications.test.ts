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
