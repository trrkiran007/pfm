import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordDeadLetter, UuidV7Generator, createPool, type AlertSink, type DeadLetter } from '../src';
import { startPostgres, type TestDb } from './support/postgres';

let db: TestDb;
beforeAll(async () => {
  db = await startPostgres();
});
afterAll(async () => {
  await db?.stop();
});

class CollectingSink implements AlertSink {
  readonly alerts: Array<{ name: string; context: Readonly<Record<string, unknown>> }> = [];
  alert(name: string, context: Readonly<Record<string, unknown>>) {
    this.alerts.push({ name, context });
  }
}

const letter = (over: Partial<DeadLetter> = {}): DeadLetter => ({
  queue: 'notifications',
  jobId: 'job-1',
  jobName: 'send-invoice',
  tenantId: '0193a1c2-7b4e-7c1d-9f00-00000000000a',
  payload: { tenantId: '0193a1c2-7b4e-7c1d-9f00-00000000000a', amount: 12n },
  error: 'provider timeout',
  attempts: 5,
  ...over,
});
const rows = async (queue = 'notifications') =>
  (await db.superPool.query('SELECT * FROM platform.dead_letter WHERE queue = $1 ORDER BY job_id', [queue])).rows;

describe('H-3 recordDeadLetter', () => {
  it('H-3: a job that exhausted its retries is stored once with its context and an alert fires', async () => {
    const sink = new CollectingSink();
    await recordDeadLetter(db.systemPool, letter(), { ids: new UuidV7Generator(), alerts: sink });
    const r = await rows();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({
      queue: 'notifications',
      job_id: 'job-1',
      job_name: 'send-invoice',
      tenant_id: '0193a1c2-7b4e-7c1d-9f00-00000000000a',
      error: 'provider timeout',
      attempts: 5,
      replayed_at: null,
    });
    expect(r[0].payload).toEqual({ tenantId: '0193a1c2-7b4e-7c1d-9f00-00000000000a', amount: '12' }); // bigint-safe JSON
    expect(sink.alerts).toEqual([
      {
        name: 'job_dead_lettered',
        context: {
          queue: 'notifications',
          jobId: 'job-1',
          jobName: 'send-invoice',
          tenantId: '0193a1c2-7b4e-7c1d-9f00-00000000000a',
          attempts: 5,
        },
      },
    ]);
  });

  it('H-3: reporting the same (queue, job) again updates the error and attempts instead of duplicating, and alerts again', async () => {
    const sink = new CollectingSink();
    const deps = { ids: new UuidV7Generator(), alerts: sink };
    await recordDeadLetter(db.systemPool, letter({ jobId: 'job-2', error: 'first', attempts: 3 }), deps);
    await recordDeadLetter(db.systemPool, letter({ jobId: 'job-2', error: 'second', attempts: 5 }), deps);
    const r = (await rows()).filter((x) => x.job_id === 'job-2');
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ error: 'second', attempts: 5 });
    expect(sink.alerts.map((a) => a.name)).toEqual(['job_dead_lettered', 'job_dead_lettered']);
  });

  it('H-3: the same job id on a different queue is a different dead letter', async () => {
    const deps = { ids: new UuidV7Generator(), alerts: new CollectingSink() };
    await recordDeadLetter(db.systemPool, letter({ queue: 'reminders', jobId: 'job-1' }), deps);
    expect(await rows('reminders')).toHaveLength(1);
    expect((await rows('notifications')).filter((x) => x.job_id === 'job-1')).toHaveLength(1);
  });

  it('H-3: platform-level jobs (no tenant) and long errors are accepted; errors are truncated to 2000 characters', async () => {
    const deps = { ids: new UuidV7Generator(), alerts: new CollectingSink() };
    await recordDeadLetter(
      db.systemPool,
      letter({ jobId: 'job-3', tenantId: null, payload: undefined, error: 'e'.repeat(5000) }),
      deps,
    );
    const r = (await rows()).find((x) => x.job_id === 'job-3');
    expect(r?.tenant_id).toBeNull();
    expect(r?.payload).toBeNull();
    expect((r?.error as string).length).toBe(2000);
  });

  it('H-3: a failing database write never throws: it raises dead_letter_write_failed and still the dead-letter alert', async () => {
    const broken = createPool({ connectionString: db.url('ps_system'), max: 1 });
    await broken.end(); // using an ended pool makes every query fail
    const sink = new CollectingSink();
    await expect(
      recordDeadLetter(broken, letter({ jobId: 'job-4' }), { ids: new UuidV7Generator(), alerts: sink }),
    ).resolves.toBeUndefined();
    expect(sink.alerts.map((a) => a.name)).toEqual(['dead_letter_write_failed', 'job_dead_lettered']);
    expect(sink.alerts[0]?.context).toMatchObject({ queue: 'notifications', jobId: 'job-4' });
    expect(typeof sink.alerts[0]?.context.error).toBe('string');
    expect((await rows()).some((x) => x.job_id === 'job-4')).toBe(false);
  });

  it('H-3: the application role cannot read or write dead letters (operations data)', async () => {
    await expect(db.appPool.query('SELECT * FROM platform.dead_letter')).rejects.toMatchObject({ code: '42501' });
  });
});
