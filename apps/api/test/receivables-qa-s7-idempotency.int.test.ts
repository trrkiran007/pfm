import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drainMemberInvitations } from './support/consumers';
import { startHarness, type Harness } from './support/harness';
import { csvPost, expectStatus } from './support/registry';
import type { Body } from './support/registry';
import { LINE, makeProperty, newKey, postInvoice, sql, unitBody, type PropertyFixture } from './support/receivables-s2';
import { accountOf } from './support/receivables-s3';
import { acceptInviteRaw, buildWorld, freshToken, switchTo, type TenantWorld } from './support/world';

/**
 * Independent contract-tester probes, I4 slice 7, ADR-0007 on both statement-export POSTs (BIL-13, API-07, ADR-0006,
 * BR-ACC-01): the same key returns the first result and writes nothing more, the same key with another payload (or another
 * account) is 422 IDEMPOTENCY_KEY_REUSED, a key never crosses users, and a refused request does not use up its key. Rows and
 * outbox events are counted in PostgreSQL as the container superuser.
 */
let h: Harness;
let a: TenantWorld;
let staff: string;
let P: PropertyFixture;
let acctA: string;
let acctB: string;
let first: { token: string };
let second: { token: string };
const HEADER = 'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary';
const RANGE = { from: '2026-04-01', to: '2026-06-30' };

async function consumerFor(mobile: string, unit: string, primary: boolean): Promise<{ token: string }> {
  const row = `Resident ${mobile.slice(-4)},${mobile},,en,,${unit},owner,2026-01-01,,${primary ? 'yes' : 'no'}`;
  expect(
    (await csvPost(h, `/properties/${P.id}/members/import?invite=true`, staff, [HEADER, row].join('\r\n') + '\r\n'))
      .status,
  ).toBe(200);
  await drainMemberInvitations(h);
  const accepted = await acceptInviteRaw(h, mobile, { displayName: `Resident ${mobile.slice(-4)}` });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  return { token: await switchTo(h, accepted.body.accessToken as string, { tenantId: a.tenantId, propertyId: P.id }) };
}

beforeAll(async () => {
  h = await startHarness();
  a = (await buildWorld(h)).alpha;
  staff = await freshToken(h, a.admin);
  P = await makeProperty(h, staff, 'QA S7 Idem', { unitCodes: ['I-1', 'I-2'] });
  await expectStatus(await postInvoice(h, staff, P.id, unitBody(P.units['I-1']!, [LINE])), 201);
  await expectStatus(await postInvoice(h, staff, P.id, unitBody(P.units['I-2']!, [LINE])), 201);
  acctA = (await accountOf(h, P.id, P.units['I-1']!))!.id;
  acctB = (await accountOf(h, P.id, P.units['I-2']!))!.id;
  first = await consumerFor('+919800007201', 'I-1', true);
  second = await consumerFor('+919800007202', 'I-1', false);
}, 600_000);
afterAll(async () => {
  await h?.close();
});

interface Variant {
  readonly name: string;
  readonly post: (
    key: string | undefined,
    body: unknown,
    account?: string,
    token?: string,
  ) => Promise<{ status: number; body: Body }>;
  readonly token: () => string;
}
const variants: Variant[] = [
  {
    name: 'staff POST /properties/{propertyId}/accounts/{accountId}/statement-exports',
    token: () => staff,
    post: (key, body, account = acctA, token = staff) =>
      h.req('post', `/properties/${P.id}/accounts/${account}/statement-exports`, {
        token,
        body,
        headers: key === undefined ? {} : { 'Idempotency-Key': key },
      }) as Body,
  },
  {
    name: 'consumer POST /me/accounts/{accountId}/statement-exports',
    token: () => first.token,
    post: (key, body, account = acctA, token = first.token) =>
      h.req('post', `/me/accounts/${account}/statement-exports?propertyId=${P.id}`, {
        token,
        body,
        headers: key === undefined ? {} : { 'Idempotency-Key': key },
      }) as Body,
  },
];

const exportRows = (account: string) =>
  sql<{ id: string; period_from: string; period_to: string }>(
    h,
    `SELECT id, period_from::text, period_to::text FROM receivables.statement_export WHERE account_id = $1 ORDER BY id`,
    [account],
  );
const eventsOf = (exportIds: string[]) =>
  sql<{ payload: Record<string, unknown> }>(
    h,
    `SELECT payload FROM receivables.outbox_event WHERE type = 'receivables.statement.requested.v1' AND aggregate_id = ANY($1::uuid[])`,
    [exportIds],
  );

for (const v of variants) {
  describe(`ADR-0007 / BIL-13 ${v.name}`, () => {
    it('ADR-0007: no Idempotency-Key is 400 IDEMPOTENCY_KEY_REQUIRED and a malformed one is 400 IDEMPOTENCY_KEY_INVALID, nothing written', async () => {
      const before = (await exportRows(acctA)).length;
      const none = await v.post(undefined, RANGE);
      expect([none.status, none.body.error.code]).toEqual([400, 'IDEMPOTENCY_KEY_REQUIRED']);
      for (const bad of ['short', 'has spaces in the key 1234567890', 'x'.repeat(129)]) {
        const res = await v.post(bad, RANGE);
        expect([res.status, res.body.error.code], bad).toEqual([400, 'IDEMPOTENCY_KEY_INVALID']);
      }
      expect((await exportRows(acctA)).length).toBe(before);
    });

    it('ADR-0007: the same key and payload twice is 201 both times with the same export, one row and one statement.requested event', async () => {
      const key = newKey(h);
      const range = v.name.startsWith('staff')
        ? { from: '2026-01-01', to: '2026-01-31' }
        : { from: '2026-02-01', to: '2026-02-28' };
      const before = (await exportRows(acctA)).length;
      const one = await v.post(key, range);
      const two = await v.post(key, range);
      expect([one.status, two.status], JSON.stringify([one.body, two.body])).toEqual([201, 201]);
      expect(two.body).toEqual(one.body);
      const rows = await exportRows(acctA);
      expect(rows.length - before).toBe(1);
      expect(rows.filter((r) => r.id === one.body.id)).toHaveLength(1);
      const events = await eventsOf([one.body.id]);
      expect(events).toHaveLength(1);
      expect(events[0]!.payload).toEqual({
        statementExportId: one.body.id,
        accountId: acctA,
        periodFrom: range.from,
        periodTo: range.to,
      });
      const audit = await sql<{ n: string }>(
        h,
        `SELECT count(*)::text AS n FROM audit.audit_log WHERE action = 'receivables.statement-export.requested' AND entity_id = $1`,
        [one.body.id],
      );
      expect(audit[0]!.n).toBe('1');
    });

    it('ADR-0007: a key order or whitespace difference in the same JSON payload is the same request (canonical body)', async () => {
      const key = newKey(h);
      const one = await v.post(key, { from: '2026-03-01', to: '2026-03-31' });
      const two = await v.post(key, { to: '2026-03-31', from: '2026-03-01' });
      expect([one.status, two.status]).toEqual([201, 201]);
      expect(two.body.id).toBe(one.body.id);
    });

    it('ADR-0007: the same key with another range is 422 IDEMPOTENCY_KEY_REUSED and writes nothing', async () => {
      const key = newKey(h);
      const one = await v.post(key, RANGE);
      expect(one.status).toBe(201);
      const before = (await exportRows(acctA)).length;
      const other = await v.post(key, { from: RANGE.from, to: '2026-06-29' });
      expect([other.status, other.body.error.code]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
      expect(JSON.stringify(other.body)).not.toContain(one.body.id);
      expect((await exportRows(acctA)).length).toBe(before);
    });

    // A consumer holds one unit account in this fixture; the staff user can name both, so this is asserted on the staff route.
    if (v.name.startsWith('staff'))
      it('ADR-0007: the same key and payload on another account is 422 IDEMPOTENCY_KEY_REUSED for one actor (the route is part of the request)', async () => {
        const key = newKey(h);
        const one = await v.post(key, RANGE, acctB);
        expect(one.status, JSON.stringify(one.body)).toBe(201);
        const other = await v.post(key, RANGE, acctA);
        expect([other.status, other.body.error.code]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
      });

    it('ADR-0007: eight parallel requests with one key create exactly one export; every answer is the one export (201) or an in-progress 409', async () => {
      const key = newKey(h);
      const range = { from: '2026-05-01', to: '2026-05-31' };
      const before = await exportRows(acctA);
      const answers = await Promise.all(Array.from({ length: 8 }, () => v.post(key, range)));
      const created = answers.filter((r) => r.status === 201);
      expect(created.length).toBeGreaterThanOrEqual(1);
      for (const r of answers) expect([201, 409], JSON.stringify(r.body)).toContain(r.status);
      expect(new Set(created.map((r) => r.body.id)).size).toBe(1);
      const after = await exportRows(acctA);
      expect(after.length - before.length).toBe(1);
      expect(await eventsOf([created[0]!.body.id])).toHaveLength(1);
    });

    it('ADR-0007: a refused request (validation) does not use up its key; the same key then works with a valid range', async () => {
      const key = newKey(h);
      const bad = await v.post(key, { from: '2025-01-01', to: '2026-01-02' });
      expect(bad.status).toBe(400);
      const good = await v.post(key, { from: '2026-07-01', to: '2026-07-31' });
      expect(good.status, JSON.stringify(good.body)).toBe(201);
    });

    it('BIL-13 validation: unknown keys, a missing body, a missing end and a reversed range are 400 and write nothing', async () => {
      const before = (await exportRows(acctA)).length;
      for (const body of [
        { from: '2026-04-01', to: '2026-04-30', extra: 1 },
        { from: '2026-04-01' },
        { from: '2026-05-01', to: '2026-04-30' },
        { from: 'not-a-date', to: '2026-04-30' },
        {},
      ]) {
        const res = await v.post(newKey(h), body);
        expect([res.status, res.body.error.code], JSON.stringify(body)).toEqual([400, 'VALIDATION_FAILED']);
      }
      expect((await exportRows(acctA)).length).toBe(before);
    });
  });
}

describe('ADR-0007 a key never crosses users, and never answers for a refused caller', () => {
  it("ADR-0007 / BR-ACC-02: a second occupant using the first occupant's key and payload gets their own export, never the first one's answer", async () => {
    const key = newKey(h);
    const one = await h.req('post', `/me/accounts/${acctA}/statement-exports?propertyId=${P.id}`, {
      token: first.token,
      body: RANGE,
      headers: { 'Idempotency-Key': key },
    });
    expect(one.status).toBe(201);
    const two = await h.req('post', `/me/accounts/${acctA}/statement-exports?propertyId=${P.id}`, {
      token: second.token,
      body: RANGE,
      headers: { 'Idempotency-Key': key },
    });
    expect(two.status, JSON.stringify(two.body)).toBe(201);
    expect(two.body.id).not.toBe(one.body.id);
  });

  it("ADR-0007 / BR-ACC-01: a staff user replaying a consumer's key on the consumer route gets no replay of the consumer's answer", async () => {
    const key = newKey(h);
    const one = await h.req('post', `/me/accounts/${acctA}/statement-exports?propertyId=${P.id}`, {
      token: first.token,
      body: RANGE,
      headers: { 'Idempotency-Key': key },
    });
    expect(one.status).toBe(201);
    const staffReplay = await h.req('post', `/properties/${P.id}/accounts/${acctA}/statement-exports`, {
      token: staff,
      body: RANGE,
      headers: { 'Idempotency-Key': key },
    });
    expect(staffReplay.status).toBe(201);
    expect(staffReplay.body.id).not.toBe(one.body.id);
  });

  it('BR-ACC-02 / ADR-0007: a refused caller replaying a stored key still gets 404, not the stored answer', async () => {
    const key = newKey(h);
    const one = await h.req('post', `/me/accounts/${acctA}/statement-exports?propertyId=${P.id}`, {
      token: first.token,
      body: RANGE,
      headers: { 'Idempotency-Key': key },
    });
    expect(one.status).toBe(201);
    const other = await consumerFor('+919800007203', 'I-2', true);
    const res = await h.req('post', `/me/accounts/${acctA}/statement-exports?propertyId=${P.id}`, {
      token: other.token,
      body: RANGE,
      headers: { 'Idempotency-Key': key },
    });
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain(one.body.id);
  });

  it('BIL-13: each export GET shows only its own range, and the staff and consumer reads of one export agree', async () => {
    const key = newKey(h);
    const made = await h.req('post', `/me/accounts/${acctA}/statement-exports?propertyId=${P.id}`, {
      token: first.token,
      body: { from: '2026-08-01', to: '2026-08-31' },
      headers: { 'Idempotency-Key': key },
    });
    expect(made.status).toBe(201);
    const mine = await h.get(`/me/accounts/${acctA}/statement-exports/${made.body.id}`, first.token, {
      propertyId: P.id,
    });
    const theirs = await h.get(`/properties/${P.id}/accounts/${acctA}/statement-exports/${made.body.id}`, staff);
    expect(mine.status).toBe(200);
    expect(theirs.status).toBe(200);
    expect(mine.body).toEqual(theirs.body);
    expect(mine.body).toMatchObject({
      from: '2026-08-01',
      to: '2026-08-31',
      state: 'requested',
      url: null,
      urlExpiresAt: null,
    });
  });
});
