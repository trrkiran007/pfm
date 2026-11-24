import { describe, expect, it } from 'vitest';
import { loadEnv } from './env';

const BASE = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://ps_app:not-a-secret@localhost:5432/propsquare',
  REDIS_URL: 'redis://localhost:6379',
};

describe('m6 (I4 S6, BIL-06, R-01): the receivables scheduled intervals are settings with the BRD defaults', () => {
  it('m6: Given no interval variables, When the environment loads, Then the schedule is hourly, the sweep 15 minutes, the stale threshold 30 minutes and the reconciliation daily', () => {
    const env = loadEnv(BASE);
    expect(env.RUN_SCHEDULE_INTERVAL_MS).toBe(3_600_000);
    expect(env.RUN_SWEEP_INTERVAL_MS).toBe(900_000);
    expect(env.RUN_STALE_AFTER_MS).toBe(1_800_000);
    expect(env.RECONCILE_INTERVAL_MS).toBe(86_400_000);
  });

  it('m6: Given a configured interval, When the environment loads, Then the configured value is read', () => {
    const env = loadEnv({ ...BASE, RUN_SCHEDULE_INTERVAL_MS: '120000', RECONCILE_INTERVAL_MS: '3600000' });
    expect(env.RUN_SCHEDULE_INTERVAL_MS).toBe(120_000);
    expect(env.RECONCILE_INTERVAL_MS).toBe(3_600_000);
  });
});
