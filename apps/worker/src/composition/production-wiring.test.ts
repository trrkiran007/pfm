import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { lateBoundInvitationSender, PRODUCTION_WORKER_FLAGS } from './production-wiring';
import { SECRET_MESSAGE_PURGE_JOB, communicationsScheduledJobs } from '../communications/jobs';

/**
 * Tester observation (I7 slice 5 fix pass): the worker's production wiring. main.ts turns on the completed catalogue and the paid
 * booking saga through PRODUCTION_WORKER_FLAGS, binds the member invitation sender late (once the composition exists), and
 * schedules the daily secret_message purge (R32 m8).
 */
describe('worker main.ts production wiring', () => {
  it('COM-02 / OQ-332: the production flags turn on the catalogue notices and the paid booking saga; main.ts spreads them', () => {
    expect(PRODUCTION_WORKER_FLAGS).toEqual({ paidBookingSaga: true, catalogueNotices: true });
    const main = readFileSync(resolve(__dirname, '../main.ts'), 'utf8');
    expect(main).toContain('...PRODUCTION_WORKER_FLAGS');
    expect(main).toContain('lateBoundInvitationSender(');
    expect(main).toContain('secretMessages: { purge: ports.secretMessagePurge }');
  });

  it('OQ-331: the late-bound invitation sender refuses before it is bound and delegates after', async () => {
    const late = lateBoundInvitationSender();
    const input = {
      to: { kind: 'email', value: 'a@example.test' },
      token: 't',
      tenantName: 'T',
      role: 'CONSUMER',
      expiresAt: new Date(),
    } as never;
    await expect(Promise.resolve().then(() => late.sender.send(input))).rejects.toThrow(/not bound/);
    const seen: unknown[] = [];
    late.bind({ send: async (i: unknown) => void seen.push(i) });
    await late.sender.send(input);
    expect(seen).toEqual([input]);
  });

  it('R32 m8: the daily secret_message purge is a system job when configured', async () => {
    let runs = 0;
    const jobs = communicationsScheduledJobs({
      backfill: { run: async () => undefined as never },
      secretMessages: { purge: { run: async () => ((runs += 1), { purged: 0 }) } },
    });
    const job = jobs.find((j) => j.name === SECRET_MESSAGE_PURGE_JOB);
    expect(job).toMatchObject({ kind: 'system', everyMs: 24 * 3_600_000 });
    await (job as unknown as { run: () => Promise<void> }).run();
    expect(runs).toBe(1);
    expect(SECRET_MESSAGE_PURGE_JOB).toBe('communications.secret-message-purge');
  });
});
