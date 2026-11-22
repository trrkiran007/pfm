import { describe, expect, it } from 'vitest';
import { loadEnv } from './env';

const BASE = {
  NODE_ENV: 'development',
  DATABASE_URL: 'postgres://ps_app:ps_app_local@localhost:55432/propsquare',
  REDIS_URL: 'redis://localhost:56379',
};

describe('I4 configuration for receivables', () => {
  it('RWA-01: the receivables key-encryption key is read from RECEIVABLES_KEK and is optional at parse time', () => {
    expect(loadEnv({ ...BASE }).RECEIVABLES_KEK).toBeUndefined();
    expect(loadEnv({ ...BASE, RECEIVABLES_KEK: 'AAAA' }).RECEIVABLES_KEK).toBe('AAAA');
  });

  it('OQ-12 / ADR-0006: the outbox relay drains the receivables schema by default', () => {
    expect(loadEnv({ ...BASE }).OUTBOX_SCHEMAS).toContain('receivables');
  });
});
