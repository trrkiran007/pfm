// QA probes of I5 slice 0 (BIL-07, BIL-13, ADR-0006): shared set-up for the render-queue probe files. Synthetic data only.
import { InvoiceService, StatementExportService } from '@propsquare/application-receivables';
import { RENDER_QUEUE } from '@propsquare/contracts';
import { redisConnectionFromUrl, UuidV7Generator } from '@propsquare/platform';
import { FixedClock, type Actor } from '@propsquare/shared-kernel';
import { Queue, Worker } from 'bullmq';
import { extractText, getDocumentProxy } from 'unpdf';
import { expect } from 'vitest';
import { renderJobOptions } from '../src/render/publisher';
import type { renderProcessor } from '../src/render/processor';
import type { WorkerDb } from './support/db';
import { fakeParties, flat, receivablesDepsFor, seedBilling, type FakeProperty } from './support/receivables';

export const ids = new UuidV7Generator();
export const UNIT_TYPE = ids.next();
export const NOW = new Date('2026-11-30T19:00:00Z');
/** Recognisable synthetic personal data: none of it may reach a log, an alert or a dead letter. */
export const PII = { member: 'Zorblat Quimby', unit: 'QZ-777' };

export async function pdfText(bytes: Uint8Array): Promise<string> {
  const doc = await getDocumentProxy(new Uint8Array(bytes));
  const { text } = await extractText(doc, { mergePages: true });
  return text.replace(/\s+/g, ' ');
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until<T>(what: string, probe: () => Promise<T | null | false>, timeoutMs = 60_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const v = await probe();
    if (v) return v;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

export interface Tenant {
  readonly tenantId: string;
  readonly propertyId: string;
  readonly unitId: string;
  readonly actor: Actor;
  readonly deps: ReturnType<typeof receivablesDepsFor>;
  readonly meta: { requestId: string; ip: null; userAgent: null };
}

export async function newTenant(db: WorkerDb): Promise<Tenant> {
  const tenantId = ids.next();
  const propertyId = ids.next();
  const unitId = ids.next();
  const member = ids.next();
  const fp: FakeProperty = {
    tenantId,
    propertyId,
    timezone: 'Asia/Kolkata',
    units: [flat(unitId, ids.next(), UNIT_TYPE, PII.unit)],
    occupants: { [unitId]: member },
    members: [{ id: member, name: PII.member, status: 'active' }],
  };
  await seedBilling(db, { tenantId, propertyId, invoiceDay: 1, runMode: 'wait_for_approval', units: [unitId] });
  const deps = receivablesDepsFor(db, new FixedClock(NOW), fakeParties([fp]));
  const actor: Actor = {
    userId: ids.next(),
    sessionId: ids.next(),
    isPlatformAdmin: false,
    activeTenantId: tenantId,
    activePropertyId: propertyId,
    grants: [{ role: 'TENANT_ADMIN', tenantId, propertyId: null }],
  };
  return { tenantId, propertyId, unitId, actor, deps, meta: { requestId: 'qa-i5s0', ip: null, userAgent: null } };
}

export async function postInvoiceOn(db: WorkerDb, t: Tenant, amountMinor = 7000) {
  const created = await new InvoiceService(t.deps).create(
    t.actor,
    t.propertyId,
    { target: { unitId: t.unitId }, lines: [{ description: 'Levy', hsnSac: null, taxRateBp: 0, amountMinor }] },
    { key: ids.next(), requestHash: ids.next() },
    t.meta,
  );
  expect(created.ok, JSON.stringify(created)).toBe(true);
  return invoiceRow(db, t.propertyId);
}

export async function invoiceRow(db: WorkerDb, propertyId: string) {
  const r = await db.superPool.query<{ id: string; number: string; account_id: string; version: number }>(
    `SELECT id, number, account_id, version FROM receivables.invoice WHERE property_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [propertyId],
  );
  return r.rows[0]!;
}

export async function cancelInvoice(t: Tenant, invoiceId: string, version: number) {
  const r = await new InvoiceService(t.deps).cancel(
    t.actor,
    t.propertyId,
    invoiceId,
    { reason: 'Raised in error', version },
    { key: ids.next(), requestHash: ids.next() },
    t.meta,
  );
  expect(r.ok, JSON.stringify(r)).toBe(true);
}

export async function requestStatement(t: Tenant, accountId: string) {
  const svc = new StatementExportService(t.deps, {
    objects: { putObject: async () => undefined, presignGet: async () => ({ url: '', expiresAt: '' }) } as never,
    linkSeconds: 300,
  });
  const r = await svc.request(
    t.actor,
    t.propertyId,
    accountId,
    { from: '2026-12-01', to: '2026-12-31' },
    { key: ids.next(), requestHash: ids.next() },
    t.meta,
  );
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return r.ok ? r.value.body.id : '';
}

export function queueAndWorkers(
  redisUrl: string,
  processors: ReturnType<typeof renderProcessor>[],
  opts = renderJobOptions(),
) {
  const connection = redisConnectionFromUrl(redisUrl);
  const queue = new Queue(RENDER_QUEUE, { connection, defaultJobOptions: opts });
  const workers = processors.map(
    (p) => new Worker(RENDER_QUEUE, p, { connection: redisConnectionFromUrl(redisUrl), concurrency: 1 }),
  );
  return {
    queue,
    workers,
    stop: async () => {
      await Promise.all(workers.map((w) => w.close()));
      await queue.close();
    },
  };
}
