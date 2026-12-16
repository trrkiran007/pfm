import { createPropSquareClient } from '@propsquare/contracts/client';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEV_PASSWORD, seedDemo, type DemoSeed } from '../scripts/seed-core';
import { communicationsPipeline } from './support/e2e-communications';
import { drainInvoiceNotices, drainRunPosts } from './support/e2e-worker';
import { MIN_CLIENT_VERSION, startHarness, type Harness } from './support/harness';
import { expectLedgerAndNumbering } from './support/receivables-s2';

/**
 * E2E-02 (BRD section 10, I4.md Performance and journey): the monthly maintenance cycle through the generated typed
 * client only. Preview the month's run for Green Meadows, check 200 items and the exact paise per unit type, post, wait for
 * completion, assert 200 posted invoices with gapless numbers and ledger equal to the stored balances, re-run the same
 * period for 0 invoices (BR-BIL-01), and notify each bill-to member once on the fake port (vacant units none). The same
 * journey runs for the Meadows Club membership run (members, no units).
 *
 * Database reads are for the assertions only. The worker's two steps (the run poster and the invoice notifier) are driven
 * from the outbox by the same application use cases the worker composes (support/e2e-worker.ts).
 */

let h: Harness;
let seed: DemoSeed;
let token = '';
let client: ReturnType<typeof createPropSquareClient>;

/** The journey's money rules, written from the demo plan definition (I4.md Seed), not from the server code. */
const FIXED_PAISE = 50000n;
const PER_SQFT_PAISE = 300n;
const TAX_BP = 1800n;
const halfUp = (x: bigint, bp: bigint) => (x * bp + 5000n) / 10000n;
/** Amount of the flat maintenance plan for one flat: fixed plus per square foot, each taxed at 18 per cent, half-up per line. */
const flatTotal = (sqft: number): bigint => {
  const fixed = FIXED_PAISE;
  const area = PER_SQFT_PAISE * BigInt(sqft);
  return fixed + halfUp(fixed, TAX_BP) + area + halfUp(area, TAX_BP);
};
/** Club membership: one fixed line of 2,500.00 rupees at 18 per cent. */
const MEMBERSHIP_PAISE = 250000n;
const membershipTotal = (): bigint => MEMBERSHIP_PAISE + halfUp(MEMBERSHIP_PAISE, TAX_BP);

/** The month of the run: any day of the current month in the property's zone (Asia/Kolkata). */
const IST = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kolkata',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const todayIst = () => IST.format(new Date());

/**
 * m9: the financial year is derived from the run's period, not written into the test. April to March, named by its starting
 * year (BR-MNY-06). An invoice number is INV/<two digits of the start year and of the next year>/<six digits>, so 2026-27
 * is INV/2627/... (ADR-0008: numbers are display only; the test checks their shape and their year part).
 */
const fyStartOf = (isoDate: string): number => {
  const year = Number(isoDate.slice(0, 4));
  return Number(isoDate.slice(5, 7)) >= 4 ? year : year - 1;
};
const fyCodeOf = (startYear: number): string => `${String(startYear).slice(-2)}${String(startYear + 1).slice(-2)}`;

let serial = 0;
const key = () => `e2e-02-${h.ids.next()}-${++serial}`;

type Page<T> = { items: T[]; pageInfo?: { nextCursor?: string | null } | null };
/** Every item of a cursor-paged list, read through the typed client. */
async function everyPage<T>(
  fetchPage: (cursor: string | undefined) => Promise<{ data?: Page<T>; response: Response }>,
) {
  const out: T[] = [];
  let cursor: string | undefined;
  do {
    const r = await fetchPage(cursor);
    expect(r.response.status).toBe(200);
    out.push(...(r.data?.items ?? []));
    cursor = r.data?.pageInfo?.nextCursor ?? undefined;
  } while (cursor !== undefined && cursor !== null);
  return out;
}

async function signInAs(email: string, tenantId: string, propertyId: string): Promise<string> {
  const login = await client.POST('/api/v1/auth/login', {
    body: { email, password: DEV_PASSWORD, device: { platform: 'script', name: 'e2e-02' } },
  });
  expect(login.response.status, `sign in ${email}`).toBe(200);
  token = login.data!.accessToken;
  const sw = await client.POST('/api/v1/auth/context', { body: { tenantId, propertyId, scope: 'tenant' } });
  expect(sw.response.status, `switch context for ${email}`).toBe(200);
  return sw.data!.accessToken;
}

beforeAll(async () => {
  h = await startHarness({ listen: true });
  seed = await seedDemo({
    services: h.built.services,
    pool: h.built.pool,
    otp: h.otp,
    invites: h.invites,
    migrate: (text, params) => h.db.superPool.query(text, params),
  });
  const port = (h.server.address() as AddressInfo).port;
  client = createPropSquareClient({
    baseUrl: `http://127.0.0.1:${port}`,
    clientVersion: MIN_CLIENT_VERSION,
    clientPlatform: 'script',
    getAccessToken: () => token,
  });
  token = await signInAs('accountant@propsquare.test', seed.tenantId, seed.greenId);
}, 900_000);
afterAll(async () => {
  await h?.close();
});

/** Preview, post, drive the worker to the end, and read the run back through the API. */
async function previewAndPost(propertyId: string, body: Record<string, unknown>) {
  const preview = await client.POST('/api/v1/properties/{propertyId}/invoice-runs', {
    params: { path: { propertyId }, header: { 'idempotency-key': key() } },
    body: body as never,
  });
  expect(preview.response.status, JSON.stringify(preview.error)).toBe(201);
  return preview.data!;
}

async function postRun(propertyId: string, run: { id: string; version: number }) {
  const posted = await client.POST('/api/v1/properties/{propertyId}/invoice-runs/{runId}/post', {
    params: { path: { propertyId, runId: run.id }, header: { 'idempotency-key': key() } },
    body: { version: run.version },
  });
  expect(posted.response.status, JSON.stringify(posted.error)).toBe(202);
  // The worker: the poster runs each post request, then the notifier runs each invoice-posted event (I4 S6).
  await drainRunPosts(h, propertyId);
  await drainInvoiceNotices(h, propertyId);
  const read = await client.GET('/api/v1/properties/{propertyId}/invoice-runs/{runId}', {
    params: { path: { propertyId, runId: run.id } },
  });
  expect(read.response.status).toBe(200);
  return read.data!;
}

describe('E2E-02 monthly maintenance cycle: Green Meadows', () => {
  let greenRun: { id: string; version: number; counts: { items: number; ready: number; exception: number } };

  it('E2E-02 preview: 200 unit items ready with no exception or skip; the 200 occupant members are not run subjects (OQ-95); each unit total is the exact paise of its unit type', async () => {
    const run = await previewAndPost(seed.greenId, { kind: 'recurring', period: todayIst() });
    greenRun = run as typeof greenRun;
    expect(run.counts).toMatchObject({ items: 200, ready: 200, skipped: 0, exception: 0 });

    const items = await everyPage(
      (cursor) =>
        client.GET('/api/v1/properties/{propertyId}/invoice-runs/{runId}/items', {
          params: { path: { propertyId: seed.greenId, runId: run.id }, query: { limit: 200, cursor } },
        }) as never,
    );
    expect(items).toHaveLength(200);
    const memberItems = (items as Array<{ subjectKind: string }>).filter((i) => i.subjectKind === 'member');
    expect(memberItems).toHaveLength(0);
    const units = await everyPage(
      (cursor) =>
        client.GET('/api/v1/properties/{propertyId}/units', {
          params: { path: { propertyId: seed.greenId }, query: { limit: 200, cursor } },
        }) as never,
    );
    const area = new Map((units as Array<{ id: string; area: string | null }>).map((u) => [u.id, Number(u.area)]));
    const byType = new Map<string, number>();
    const unitItems = (
      items as Array<{ subjectKind: string; subjectId: string; state: string; totalMinor: number }>
    ).filter((i) => i.subjectKind === 'unit');
    expect(unitItems).toHaveLength(200);
    for (const item of unitItems) {
      expect(item.state).toBe('ready');
      const sqft = area.get(item.subjectId);
      expect(sqft, `unit ${item.subjectId} has an area`).toBeGreaterThan(0);
      expect(BigInt(item.totalMinor), `unit ${item.subjectId} total`).toBe(flatTotal(sqft!));
      byType.set(String(sqft), (byType.get(String(sqft)) ?? 0) + 1);
    }
    // 2 BHK flats (1,050 sq ft) and 3 BHK flats (1,450 sq ft): 120 and 80 of the 200.
    expect(Object.fromEntries(byType)).toEqual({ '1050': 120, '1450': 80 });
  });

  it('E2E-02 post: the run completes with 200 posted invoices, numbers gapless and strictly increasing, ledger equal to the stored balances', async () => {
    const run = await postRun(seed.greenId, greenRun);
    expect(run.state).toBe('posted');
    expect(run.counts).toMatchObject({ items: 200, posted: 200, skipped: 0 });

    const invoices = await everyPage(
      (cursor) =>
        client.GET('/api/v1/properties/{propertyId}/invoices', {
          params: { path: { propertyId: seed.greenId }, query: { limit: 200, cursor } },
        }) as never,
    );
    expect(invoices).toHaveLength(200);
    expect((invoices as Array<{ status: string }>).every((i) => i.status === 'posted')).toBe(true);
    const sequences = (invoices as Array<{ number: string }>)
      .map((i) => Number(i.number.slice(-6)))
      .sort((a, b) => a - b);
    expect(sequences).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
    // m9: the year part of every number is the period's financial year, as the server reports it on the invoice.
    const fy = fyStartOf(todayIst());
    for (const i of invoices as Array<{ number: string; financialYear: number | null }>) {
      const match = /^INV\/(\d{4})\/\d{6}$/.exec(i.number);
      expect(match, `number ${i.number}`).not.toBeNull();
      expect(match![1], `year part of ${i.number}`).toBe(fyCodeOf(fy));
      expect(i.financialYear, `financial year of ${i.number}`).toBe(fy);
    }
    // m9: the posted invoices add up to the run's own totals (read from the server, never recomputed here).
    const billed = (invoices as Array<{ totalMinor: number | string }>).reduce(
      (sum, i) => sum + BigInt(i.totalMinor),
      0n,
    );
    expect(billed).toBe(BigInt(run.postedTotalMinor));
    expect(billed).toBe(BigInt(run.totalMinor));
    await expectLedgerAndNumbering(h, [seed.greenId], 'E2E-02 Green Meadows');
  });

  it('E2E-02 notify: each bill-to member of the 200 invoices receives one invoice issued notice, and no other', async () => {
    // R25 M1 (A15): the requests go through the real Communications intake and dispatch (fake providers); per billed member,
    // one email sent and one in-app item with a rendered title.
    const pipeline = communicationsPipeline(h);
    await pipeline.run(seed.tenantId);
    const per = await pipeline.perMember(seed.tenantId, seed.greenId, 'receivables.invoice.issued');
    expect(per).toHaveLength(200);
    expect(per.filter((m) => m.emailsSent !== 1 || m.inApp !== 1 || m.inAppTitled !== 1)).toEqual([]);
  });

  it('E2E-02 re-run: the same period again creates 0 invoices (BR-BIL-01)', async () => {
    const again = await previewAndPost(seed.greenId, { kind: 'recurring', period: todayIst() });
    expect(again.counts).toMatchObject({ ready: 0 });
    const done = await postRun(seed.greenId, again);
    expect(done.counts?.posted ?? 0).toBe(0);
    const stored = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM receivables.invoice WHERE property_id = $1`,
      [seed.greenId],
    );
    expect(stored.rows[0].n).toBe(200);
  });
});

describe('E2E-02 membership run: Meadows Club', () => {
  it('E2E-02 club: 150 members each invoiced the exact membership amount, posted, notified once each, ledger equal', async () => {
    const clubToken = await signInAs('accountant@propsquare.test', seed.tenantId, seed.clubId);
    token = clubToken;
    const run = await previewAndPost(seed.clubId, { kind: 'recurring', period: todayIst() });
    expect(run.counts).toMatchObject({ items: 150, ready: 150 });
    const posted = await postRun(seed.clubId, run);
    expect(posted.counts).toMatchObject({ posted: 150 });
    // m9: the run's posted total is the membership amount for each of the 150 members.
    expect(BigInt(posted.postedTotalMinor)).toBe(membershipTotal() * 150n);
    const items = await everyPage(
      (cursor) =>
        client.GET('/api/v1/properties/{propertyId}/invoice-runs/{runId}/items', {
          params: { path: { propertyId: seed.clubId, runId: run.id }, query: { limit: 200, cursor } },
        }) as never,
    );
    expect(items).toHaveLength(150);
    for (const item of items as Array<{ totalMinor: number }>) expect(BigInt(item.totalMinor)).toBe(membershipTotal());
    await expectLedgerAndNumbering(h, [seed.clubId], 'E2E-02 Meadows Club');
    // R25 M1 (A15) and R22: the membership accounts have no unit; each of the 150 members gets one email sent and one titled
    // in-app item through the real Communications pipeline ({{account.label}} is the member number).
    const pipeline = communicationsPipeline(h);
    await pipeline.run(seed.tenantId);
    const per = await pipeline.perMember(seed.tenantId, seed.clubId, 'receivables.invoice.issued');
    expect(per).toHaveLength(150);
    expect(per.filter((m) => m.emailsSent !== 1 || m.inApp !== 1 || m.inAppTitled !== 1)).toEqual([]);
  });
});
