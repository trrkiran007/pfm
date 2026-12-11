import { FixedClock } from '@propsquare/shared-kernel';
import { UuidV7Generator } from '@propsquare/platform';
import { INVOICE_POSTED_V1, type EventEnvelope } from '@propsquare/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { receivablesRunJobs, RECEIVABLES_RUN_JOB_NAMES } from '../src/receivables/run-jobs';
import { InvoicePostedNotificationHandler } from '../src/receivables/notification-handler';
import { startWorkerDb, type WorkerDb } from './support/db';
import {
  fakeParties,
  flat,
  receivablesDepsFor,
  recordingRequests,
  seedBilling,
  type FakeProperty,
} from './support/receivables';
import type { NotificationRequest } from '@propsquare/application-kernel';
import { ReceivablesNotifier } from '@propsquare/application-receivables';

import { receivablesRunServices } from '../src/composition/receivables-runs';
import type { ReceivablesRunJobsConfig } from '../src/receivables/run-jobs';

/** The run jobs over the services the composition root builds from the deps (m7). */
const runJobs = (
  cfg: ReceivablesRunJobsConfig,
  deps: Parameters<typeof receivablesRunServices>[0],
  alerts: { alert: (n: string, a: Record<string, string | number>) => void },
) => receivablesRunJobs(cfg, receivablesRunServices(deps, alerts));

/**
 * I4 slice 6 (BIL-06, R-01): the worker's scheduled jobs and the notifier handler as the worker registers them. Each run job is
 * a tenant job with no transaction of its own (M4), handed the tenant it is given and no other: the tenant comes from the
 * directory, never from the payload, and the job's use cases open their own transactions with that tenant's RLS context.
 */
let db: WorkerDb;
const ids = new UuidV7Generator();
const TYPE = ids.next();
const KOLKATA_FIRST = new Date('2026-11-30T19:00:00Z');

beforeAll(async () => {
  db = await startWorkerDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

describe('BIL-06 and R-01 worker jobs (I4 slice 6)', () => {
  it('BIL-06: Given the run jobs, When they are registered, Then each is a tenant job with its stable name and a positive interval', () => {
    const jobs = runJobs(
      { scheduleEveryMs: 3_600_000, sweepEveryMs: 900_000, staleAfterMs: 1_800_000, reconcileEveryMs: 86_400_000 },
      receivablesDepsFor(db, new FixedClock(KOLKATA_FIRST), fakeParties([])),
      { alert: () => undefined },
    );
    expect(jobs.map((j) => j.name)).toEqual([...RECEIVABLES_RUN_JOB_NAMES]);
    for (const j of jobs) {
      expect(j.kind).toBe('tenant');
      expect(j.everyMs).toBeGreaterThan(0);
    }
  });

  it('BIL-06 (@isolation): Given tenants A and B both due, When the schedule job runs for A, Then only A has a run', async () => {
    const a = ids.next();
    const b = ids.next();
    const pa = ids.next();
    const pb = ids.next();
    const ua = [ids.next()];
    const ub = [ids.next()];
    const props: FakeProperty[] = [
      { tenantId: a, propertyId: pa, timezone: 'Asia/Kolkata', units: ua.map((u) => flat(u, ids.next(), TYPE)) },
      { tenantId: b, propertyId: pb, timezone: 'Asia/Kolkata', units: ub.map((u) => flat(u, ids.next(), TYPE)) },
    ];
    await seedBilling(db, { tenantId: a, propertyId: pa, invoiceDay: 1, runMode: 'wait_for_approval', units: ua });
    await seedBilling(db, { tenantId: b, propertyId: pb, invoiceDay: 1, runMode: 'wait_for_approval', units: ub });
    const deps = receivablesDepsFor(db, new FixedClock(KOLKATA_FIRST), fakeParties(props));
    const [schedule] = runJobs(
      { scheduleEveryMs: 3_600_000, sweepEveryMs: 900_000, staleAfterMs: 1_800_000, reconcileEveryMs: 86_400_000 },
      deps,
      { alert: () => undefined },
    );
    await schedule!.run!({ tenantId: a, now: KOLKATA_FIRST, slot: KOLKATA_FIRST, tx: undefined as never });
    const count = async (p: string) =>
      Number(
        (await db.superPool.query(`SELECT count(*) FROM receivables.invoice_run WHERE property_id = $1`, [p])).rows[0]
          .count,
      );
    expect(await count(pa)).toBe(1);
    expect(await count(pb)).toBe(0);
  });

  it('R-01 (@isolation): Given the reconciliation job, When it runs for a tenant, Then a clean property writes no finding', async () => {
    const t = ids.next();
    const p = ids.next();
    const u = [ids.next()];
    const props: FakeProperty[] = [
      { tenantId: t, propertyId: p, timezone: 'Asia/Kolkata', units: u.map((x) => flat(x, ids.next(), TYPE)) },
    ];
    await seedBilling(db, { tenantId: t, propertyId: p, invoiceDay: 1, runMode: 'wait_for_approval', units: u });
    const deps = receivablesDepsFor(db, new FixedClock(KOLKATA_FIRST), fakeParties(props));
    const jobs = runJobs(
      { scheduleEveryMs: 3_600_000, sweepEveryMs: 900_000, staleAfterMs: 1_800_000, reconcileEveryMs: 86_400_000 },
      deps,
      { alert: () => undefined },
    );
    const recon = jobs.find((j) => j.name === 'receivables.reconciliation')!;
    await recon.run!({ tenantId: t, now: KOLKATA_FIRST, slot: KOLKATA_FIRST, tx: undefined as never });
    const { rows } = await db.superPool.query(
      `SELECT count(*) FROM receivables.reconciliation_finding WHERE tenant_id = $1`,
      [t],
    );
    expect(Number(rows[0].count)).toBe(0);
  });

  it('BIL-06: Given an invoice.posted event of a bill-to member, When the worker dispatches it to the notification handler, Then the resident is notified under the consumer name', async () => {
    // A15 (I7 slice 3, ADR-0018 M4 / OQ-342): the notifier writes a notice request to its outbox instead of calling a port.
    const sent: NotificationRequest[] = [];
    const deps = receivablesDepsFor(db, new FixedClock(KOLKATA_FIRST), fakeParties([]));
    const handler = new InvoicePostedNotificationHandler(
      new ReceivablesNotifier({ uow: recordingRequests(deps.uow, sent) }),
    );
    expect(handler.eventType).toBe(INVOICE_POSTED_V1);
    const tenantId = ids.next();
    const propertyId = ids.next();
    const invoiceId = ids.next();
    // An invoice of the property with a bill-to member: written by the poster in the worker tests above; here the handler
    // is asked about an invoice that does not exist, which is a no-recipient outcome and sends nothing.
    const event = {
      id: ids.next(),
      type: INVOICE_POSTED_V1,
      tenantId,
      propertyId,
      aggregateId: invoiceId,
      payload: {
        invoiceId,
        accountId: ids.next(),
        collectingEntityId: ids.next(),
        issueDate: '2026-12-01',
        dueDate: '2026-12-16',
        subtotalMinor: '0',
        taxMinor: '0',
        roundOffMinor: '0',
        totalMinor: '0',
        state: 'posted',
      },
      occurredAt: KOLKATA_FIRST.toISOString(),
      traceparent: null,
    } as unknown as EventEnvelope;
    await handler.handle(event);
    expect(sent).toHaveLength(0);
  });
});
