import { RECEIVABLES_EVENT_SCHEMAS } from '@propsquare/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import {
  cancelInvoice,
  LINE,
  makeProperty,
  postInvoice,
  sql,
  unitBody,
  type PropertyFixture,
} from './support/receivables-s2';
import { auditRows, buildWorld, type World } from './support/world';

/**
 * I4 slice 2 fix pass: refusals and rules added in this pass, over HTTP against real PostgreSQL (OQ-70, BR-BIL-04,
 * BR-PRK-08, BR-MNY-01, BR-BIL-06, ADR-0008, API-08). Each test reads its result back from the database.
 */
let h: Harness;
let w: World;
let admin: string;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  admin = w.alpha.admin.accessToken;
}, 240_000);
afterAll(async () => {
  await h?.close();
});

const counts = async (propertyId: string) => {
  const inv = await sql<{ n: string }>(h, `SELECT count(*)::text AS n FROM receivables.invoice WHERE property_id = $1`, [
    propertyId,
  ]);
  const led = await sql<{ n: string }>(
    h,
    `SELECT count(*)::text AS n FROM receivables.ledger_entry WHERE property_id = $1`,
    [propertyId],
  );
  const series = await sql<{ next: number }>(
    h,
    `SELECT next_number AS next FROM receivables.number_series WHERE property_id = $1 AND series = 'invoice' ORDER BY next_number`,
    [propertyId],
  );
  return { invoices: inv[0]!.n, ledger: led[0]!.n, series: series.map((r) => r.next) };
};

describe('OQ-70 (R1): an entity without a tax registration cannot post taxed lines', () => {
  let P: PropertyFixture;
  beforeAll(async () => {
    P = await makeProperty(h, admin, 'Fix Tax None', { unitCodes: ['T-001'], taxRegistration: null });
  });

  it('OQ-70: a taxed line is 422 TAX_REGISTRATION_REQUIRED; nothing is written and no number is taken', async () => {
    const before = await counts(P.id);
    const r = await postInvoice(h, admin, P.id, unitBody(P.units['T-001']!, [{ ...LINE, taxRateBp: 1800 }]));
    expect(r.status, JSON.stringify(r.body)).toBe(422);
    expect(r.body.error.code).toBe('TAX_REGISTRATION_REQUIRED');
    expect(await counts(P.id)).toEqual(before);
  });

  it('OQ-70: one taxed line among untaxed ones refuses the whole invoice', async () => {
    const before = await counts(P.id);
    const r = await postInvoice(
      h,
      admin,
      P.id,
      unitBody(P.units['T-001']!, [
        { ...LINE, taxRateBp: 0 },
        { ...LINE, description: 'Taxed', taxRateBp: 500 },
      ]),
    );
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('TAX_REGISTRATION_REQUIRED');
    expect(await counts(P.id)).toEqual(before);
  });

  it('OQ-70: untaxed lines still post on an entity without a registration', async () => {
    const r = await postInvoice(h, admin, P.id, unitBody(P.units['T-001']!, [{ ...LINE, taxRateBp: 0 }]));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.taxMinor).toBe(0);
    expect(r.body.totalMinor).toBe(LINE.amountMinor);
  });
});

describe('BR-BIL-04 (R2): a blocked unit is never invoiced', () => {
  let P: PropertyFixture;
  let blocked: string;
  beforeAll(async () => {
    P = await makeProperty(h, admin, 'Fix Blocked', { unitCodes: ['K-001', 'K-002'] });
    blocked = P.units['K-001']!;
    const current = await h.get(`/properties/${P.id}/units/${blocked}`, admin);
    expect(current.status, JSON.stringify(current.body)).toBe(200);
    const set = await h.patch(`/properties/${P.id}/units/${blocked}`, admin, { status: 'blocked', version: current.body.version });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
  });

  it('BR-BIL-04: an ad-hoc invoice for a blocked unit is 422 UNIT_BLOCKED; nothing is written and no account is created', async () => {
    const before = await counts(P.id);
    const r = await postInvoice(h, admin, P.id, unitBody(blocked));
    expect(r.status, JSON.stringify(r.body)).toBe(422);
    expect(r.body.error.code).toBe('UNIT_BLOCKED');
    expect(await counts(P.id)).toEqual(before);
    const accounts = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.billable_account WHERE property_id = $1 AND unit_id = $2`,
      [P.id, blocked],
    );
    expect(accounts[0]!.n).toBe('0');
  });

  it('BR-BIL-04: a vacant unit of the same property still posts', async () => {
    const r = await postInvoice(h, admin, P.id, unitBody(P.units['K-002']!));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
  });
});

describe('R4 (CLAUDE.md section 9): the outbox rows of a real posting and cancellation parse with the registered schemas', () => {
  it('R4: invoice.posted.v1 and invoice.cancelled.v1 rows parse and carry no number, name or reason', async () => {
    const P = await makeProperty(h, admin, 'Fix Outbox', { unitCodes: ['O-001'] });
    const posted = await postInvoice(h, admin, P.id, unitBody(P.units['O-001']!));
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    const cancelled = await cancelInvoice(h, admin, P.id, posted.body.id, {
      reason: 'Synthetic outbox reason',
      version: 1,
    });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    const rows = await sql<{ type: string; payload: Record<string, unknown> }>(
      h,
      `SELECT type, payload FROM receivables.outbox_event WHERE property_id = $1 AND aggregate_id = $2 ORDER BY occurred_at, type`,
      [P.id, posted.body.id],
    );
    expect(rows.map((r) => r.type).sort()).toEqual(['receivables.invoice.cancelled.v1', 'receivables.invoice.posted.v1']);
    for (const r of rows) {
      const schema = RECEIVABLES_EVENT_SCHEMAS[r.type as keyof typeof RECEIVABLES_EVENT_SCHEMAS];
      expect(schema.safeParse(r.payload).success, r.type).toBe(true);
      expect(JSON.stringify(r.payload)).not.toContain('Synthetic outbox reason');
      expect(JSON.stringify(r.payload)).not.toContain(posted.body.number);
    }
  });
});

describe('BR-ACC-01 (M6): every refused read or cancel writes exactly one access.denied row that names the entity and the actor', () => {
  let P: PropertyFixture;
  let inv: { id: string; accountId: string };
  const denialsFor = async (actorId: string) =>
    (await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [actorId])).length;
  beforeAll(async () => {
    P = await makeProperty(h, admin, 'Fix Denials', { unitCodes: ['D-001'] });
    const posted = await postInvoice(h, admin, P.id, unitBody(P.units['D-001']!));
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    inv = posted.body;
  });

  it('BR-ACC-01: another tenant reads an invoice: 404, one denial row with action, entity and actor', async () => {
    const actor = w.beta.admin.userId;
    const before = await denialsFor(actor);
    const r = await h.get(`/properties/${P.id}/invoices/${inv.id}`, w.beta.admin.accessToken);
    expect(r.status).toBe(404);
    expect(await denialsFor(actor)).toBe(before + 1);
    const row = (await auditRows(h, `action = 'access.denied' AND actor_user_id = $1 AND entity_id = $2`, [actor, inv.id]))[0];
    expect(row, 'the denial names the invoice').toBeDefined();
    expect(row!.entity_type).toBe('invoice');
    expect(row!.actor_user_id).toBe(actor);
  });

  it('BR-ACC-01: another tenant cancels an invoice: 404, one denial row, the invoice unchanged', async () => {
    const actor = w.beta.admin.userId;
    const before = await denialsFor(actor);
    const r = await cancelInvoice(h, w.beta.admin.accessToken, P.id, inv.id, { reason: 'Not yours', version: 1 });
    expect(r.status).toBe(404);
    expect(await denialsFor(actor)).toBe(before + 1);
    const row = (await auditRows(h, `action = 'access.denied' AND actor_user_id = $1 AND entity_id = $2`, [actor, inv.id]))[0];
    expect(row!.entity_type).toBe('invoice');
    const state = await sql<{ status: string; cancel_reason: string | null }>(
      h,
      `SELECT status, cancel_reason FROM receivables.invoice WHERE id = $1`,
      [inv.id],
    );
    expect(state[0]).toEqual({ status: 'posted', cancel_reason: null });
  });

  it('BR-ACC-01: another tenant reads an account: 404, one denial row naming the billable account', async () => {
    const actor = w.beta.admin.userId;
    const before = await denialsFor(actor);
    const r = await h.get(`/properties/${P.id}/accounts/${inv.accountId}`, w.beta.admin.accessToken);
    expect(r.status).toBe(404);
    expect(await denialsFor(actor)).toBe(before + 1);
    const row = (await auditRows(h, `action = 'access.denied' AND actor_user_id = $1 AND entity_id = $2`, [actor, inv.accountId]))[0];
    expect(row, 'the denial names the account').toBeDefined();
    expect(row!.entity_type).toBe('billable_account');
  });
});
