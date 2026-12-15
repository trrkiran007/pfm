// I7 exit fix pass (owner ruling R67, tenancy review T-n1; ADR-0004, ADR-0010 addendum): outside development and test the worker
// refuses to start without its ps_system pool; it never falls back to the runtime pool for the cross-tenant platform jobs.
import { describe, expect, it } from 'vitest';
import { communicationsWorkerPorts, type WorkerDeps } from './build';

const base = {
  pool: { tag: 'app' } as never,
  kek: Buffer.alloc(32, 1),
  ids: { next: () => '0193a1c2-7b4e-7c1d-9f00-000000000001' },
  clock: { now: () => new Date('2026-12-16T10:00:00Z') },
  pepper: 'worker-test-pepper-0123456789',
  invitationSender: { send: async () => undefined } as never,
};
const ports = (over: Partial<WorkerDeps>) => () =>
  communicationsWorkerPorts({ ...base, ...over } as unknown as WorkerDeps);

describe('R67 / T-n1 the worker needs its ps_system pool outside development and test', () => {
  it('T-n1: production (or staging, or an unnamed environment) without systemPool refuses to start', () => {
    for (const nodeEnv of ['production', 'staging', undefined])
      expect(ports({ nodeEnv: nodeEnv as never }), String(nodeEnv)).toThrow(/ps_system/);
  });

  it('T-n1: production with systemPool starts; development and test may omit it (the runtime pool, where the definer functions are refused)', () => {
    expect(ports({ nodeEnv: 'production', systemPool: { tag: 'system' } as never })).not.toThrow();
    for (const nodeEnv of ['development', 'test']) expect(ports({ nodeEnv }), nodeEnv).not.toThrow();
  });
});
