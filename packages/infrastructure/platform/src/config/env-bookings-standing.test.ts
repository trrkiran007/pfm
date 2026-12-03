import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadEnv } from './env';

/**
 * I6 slice 7 fix F3 (OQ-219, BR-BKG-06): how long a booking waits for Receivables' AccountStanding before it is unavailable (fail
 * closed for consumers) is validated platform configuration, not an application constant: BOOKINGS_DEFAULTER_STANDING_TIMEOUT_MS,
 * default 2000, 500 to 30000 ms, documented in env.example with its default.
 */
const BASE = {
  NODE_ENV: 'development',
  DATABASE_URL: 'postgres://ps_app:ps_app_local@localhost:55432/propsquare',
  REDIS_URL: 'redis://localhost:56379',
};

describe('F3 / OQ-219 BOOKINGS_DEFAULTER_STANDING_TIMEOUT_MS', () => {
  it('OQ-219: unset means 2000 ms; a whole number from 500 to 30000 is taken', () => {
    expect(loadEnv({ ...BASE }).BOOKINGS_DEFAULTER_STANDING_TIMEOUT_MS).toBe(2_000);
    expect(
      loadEnv({ ...BASE, BOOKINGS_DEFAULTER_STANDING_TIMEOUT_MS: '500' }).BOOKINGS_DEFAULTER_STANDING_TIMEOUT_MS,
    ).toBe(500);
    expect(
      loadEnv({ ...BASE, BOOKINGS_DEFAULTER_STANDING_TIMEOUT_MS: '30000' }).BOOKINGS_DEFAULTER_STANDING_TIMEOUT_MS,
    ).toBe(30_000);
  });

  it.each(['499', '30001', '1.5', 'soon'])('OQ-219: %s is refused at startup, naming the variable only', (v) => {
    expect(() => loadEnv({ ...BASE, BOOKINGS_DEFAULTER_STANDING_TIMEOUT_MS: v })).toThrow(
      /BOOKINGS_DEFAULTER_STANDING_TIMEOUT_MS/,
    );
  });

  it('OQ-219: env.example documents the key with its default', () => {
    const example = readFileSync(resolve(__dirname, '../../../../../env.example'), 'utf8');
    expect(example).toMatch(/^BOOKINGS_DEFAULTER_STANDING_TIMEOUT_MS=2000$/m);
  });
});
