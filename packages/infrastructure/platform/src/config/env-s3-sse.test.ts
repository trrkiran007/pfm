import { describe, expect, it } from 'vitest';
import { loadEnv } from './env';

/**
 * I5 slice 0 fix F6 (architect m2, CLAUDE.md section 11, ADR-0009, OQ-109): S3_SERVER_SIDE_ENCRYPTION is documented in env.example
 * with no value, is optional (OQ-109 is open, so nothing requires it), and admits only the value the adapters support.
 */
const BASE = {
  NODE_ENV: 'development',
  DATABASE_URL: 'postgres://ps_app:ps_app_local@localhost:55432/propsquare',
  REDIS_URL: 'redis://localhost:56379',
};

describe('F6 S3_SERVER_SIDE_ENCRYPTION configuration', () => {
  it('F6: unset is valid and means no encryption header (the local store cannot accept one)', () => {
    expect(loadEnv({ ...BASE }).S3_SERVER_SIDE_ENCRYPTION).toBeUndefined();
  });

  it('F6: an empty value (a copied env line with no value) is treated as unset, as the other optional settings are', () => {
    expect(loadEnv({ ...BASE, S3_SERVER_SIDE_ENCRYPTION: '' }).S3_SERVER_SIDE_ENCRYPTION).toBeUndefined();
  });

  it('F6: AES256 is the one value admitted', () => {
    expect(loadEnv({ ...BASE, S3_SERVER_SIDE_ENCRYPTION: 'AES256' }).S3_SERVER_SIDE_ENCRYPTION).toBe('AES256');
  });

  it('F6: any other encryption mode (for example aws:kms, which the adapter does not send) is refused at start-up', () => {
    expect(() => loadEnv({ ...BASE, S3_SERVER_SIDE_ENCRYPTION: 'aws:kms' })).toThrow();
    expect(() => loadEnv({ ...BASE, S3_SERVER_SIDE_ENCRYPTION: 'aes256' })).toThrow();
  });
});
