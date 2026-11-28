import { RECEIVABLES_EVENT_SCHEMAS } from '@propsquare/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import {
  BANK,
  cancelInvoice,
  LINE,
  makeProperty,
  postInvoice,
  sql,
  unitBody,
  type PropertyFixture,
} from './support/receivables-s2';
import { parkingFixture } from './support/registry';
import { createProperty } from './support/world';
import { auditRows, buildWorld, freshToken, type World } from './support/world';
import { freshRateWindow } from './support/rate-window';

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
  const inv = await sql<{ n: string }>(
    h,
    `SELECT count(*)::text AS n FROM receivables.invoice WHERE property_id = $1`,
    [propertyId],
  );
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
    const set = await h.patch(`/properties/${P.id}/units/${blocked}`, admin, {
      status: 'blocked',
      version: current.body.version,
    });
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
    expect(rows.map((r) => r.type).sort()).toEqual([
      'receivables.invoice.cancelled.v1',
      'receivables.invoice.posted.v1',
    ]);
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
    const row = (
      await auditRows(h, `action = 'access.denied' AND actor_user_id = $1 AND entity_id = $2`, [actor, inv.id])
    )[0];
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
    const row = (
      await auditRows(h, `action = 'access.denied' AND actor_user_id = $1 AND entity_id = $2`, [actor, inv.id])
    )[0];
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
    const row = (
      await auditRows(h, `action = 'access.denied' AND actor_user_id = $1 AND entity_id = $2`, [actor, inv.accountId])
    )[0];
    expect(row, 'the denial names the account').toBeDefined();
    expect(row!.entity_type).toBe('billable_account');
  });
});

describe('N1 / ADR-0008: the staff invoice list filters by its exact document number, inside the property', () => {
  let P: PropertyFixture;
  let inv: { id: string; number: string };
  beforeAll(async () => {
    P = await makeProperty(h, admin, 'Fix Number Filter', { unitCodes: ['N-001'] });
    const posted = await postInvoice(h, admin, P.id, unitBody(P.units['N-001']!));
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    inv = posted.body;
  });

  it('N1: the exact number returns that invoice only, one item, 200', async () => {
    const r = await h.get(`/properties/${P.id}/invoices?number=${encodeURIComponent(inv.number)}`, admin);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.items.map((x: { id: string }) => x.id)).toEqual([inv.id]);
  });

  it('N1: a number that matches nothing in this property is an empty list, 200', async () => {
    const r = await h.get(`/properties/${P.id}/invoices?number=${encodeURIComponent('INV/2627/999999')}`, admin);
    expect(r.status).toBe(200);
    expect(r.body.items).toEqual([]);
  });

  it('N1: the number is exact: the same sequence under another series prefix matches nothing', async () => {
    const other = inv.number.replace(/^INV/, 'INV2');
    const r = await h.get(`/properties/${P.id}/invoices?number=${encodeURIComponent(other)}`, admin);
    expect(r.status).toBe(200);
    expect(r.body.items).toEqual([]);
  });

  it('N1: another tenant searching a number that exists elsewhere gets an empty list (never 404, no hint)', async () => {
    const own = await makeProperty(h, w.beta.admin.accessToken, 'Fix Number Beta', { unitCodes: ['N-901'] });
    const r = await h.get(
      `/properties/${own.id}/invoices?number=${encodeURIComponent(inv.number)}`,
      w.beta.admin.accessToken,
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.items).toEqual([]);
  });

  it('N1: a malformed number is 400 VALIDATION_FAILED and matches nothing', async () => {
    for (const bad of ['INV-2627-000001', 'inv/2627/000001', 'INV/2627/1', '']) {
      const r = await h.get(`/properties/${P.id}/invoices?number=${encodeURIComponent(bad)}`, admin);
      expect(r.status, bad).toBe(400);
      expect(r.body.error.code, bad).toBe('VALIDATION_FAILED');
    }
  });

  it('N1: the number lookup is rate limited: past the window the answer is 429 RATE_LIMITED', async () => {
    let limited: { status: number; code: string } | null = null;
    let answered = 0;
    await freshRateWindow();
    for (let i = 0; i < 80 && !limited; i++) {
      const r = await h.get(`/properties/${P.id}/invoices?number=${encodeURIComponent(inv.number)}`, admin);
      if (r.status === 429) limited = { status: r.status, code: r.body.error.code };
      else {
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        answered += 1;
      }
    }
    expect(limited).toEqual({ status: 429, code: 'RATE_LIMITED' });
    expect(answered).toBeLessThanOrEqual(30);
  });
});

describe('N2 / API-08: the invoice list honours its filters, its sort and include, with keyset paging', () => {
  let P: PropertyFixture;
  const ids: string[] = [];
  const todayIst = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  beforeAll(async () => {
    P = await makeProperty(h, admin, 'Fix List Filters', { unitCodes: ['L-001', 'L-002', 'L-003'] });
    for (const code of ['L-001', 'L-002', 'L-003']) {
      const r = await postInvoice(h, admin, P.id, unitBody(P.units[code]!));
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      ids.push(r.body.id);
    }
  });

  it('N2: sort=issueDate and sort=-issueDate order by (issue date, id) and keyset paging returns every row once', async () => {
    const all = await h.get(`/properties/${P.id}/invoices?sort=issueDate`, admin);
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    const asc = all.body.items.map((x: { issueDate: string; id: string }) => [x.issueDate, x.id]);
    expect(asc).toEqual([...asc].sort((x, y) => (x[0] + x[1] < y[0] + y[1] ? -1 : 1)));
    const desc = await h.get(`/properties/${P.id}/invoices?sort=-issueDate`, admin);
    expect(desc.body.items.map((x: { id: string }) => x.id)).toEqual(
      all.body.items.map((x: { id: string }) => x.id).reverse(),
    );
    const seen: string[] = [];
    let cursor: string | null | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await h.get(
        `/properties/${P.id}/invoices?sort=-issueDate&limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
        admin,
      );
      expect(page.status, JSON.stringify(page.body)).toBe(200);
      seen.push(...page.body.items.map((x: { id: string }) => x.id));
      cursor = page.body.pageInfo.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(desc.body.items.map((x: { id: string }) => x.id));
    expect(new Set(seen).size).toBe(3);
  });

  it('N2: an unknown sort is 400 VALIDATION_FAILED', async () => {
    const r = await h.get(`/properties/${P.id}/invoices?sort=total`, admin);
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('N2: an invalid cursor on a sorted list answers the first page, as on every list', async () => {
    const r = await h.get(`/properties/${P.id}/invoices?sort=-issueDate&cursor=not-a-cursor`, admin);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.items.length).toBe(3);
  });

  it('N2: source=ad_hoc lists the ad-hoc invoices; an unknown source is 400', async () => {
    const ok = await h.get(`/properties/${P.id}/invoices?source=ad_hoc`, admin);
    expect(ok.status).toBe(200);
    expect(ok.body.items.length).toBe(3);
    // R1 (D4): recurring and opening are filter values since slice 5; each lists only its own source (possibly none).
    for (const source of ['recurring', 'opening']) {
      const r = await h.get(`/properties/${P.id}/invoices?source=${source}`, admin);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.items.every((x: { source: string }) => x.source === source)).toBe(true);
    }
    const bogus = await h.get(`/properties/${P.id}/invoices?source=bogus`, admin);
    expect(bogus.status).toBe(400);
  });

  it('N2: issuedFrom and issuedTo bound the issue date on the property day; a malformed date is 400', async () => {
    const today = todayIst();
    const inside = await h.get(`/properties/${P.id}/invoices?issuedFrom=${today}&issuedTo=${today}`, admin);
    expect(inside.status, JSON.stringify(inside.body)).toBe(200);
    expect(inside.body.items.length).toBe(3);
    const after = await h.get(`/properties/${P.id}/invoices?issuedFrom=2099-01-01`, admin);
    expect(after.body.items).toEqual([]);
    const badDate = await h.get(`/properties/${P.id}/invoices?dueFrom=2026-13-40`, admin);
    expect(badDate.status).toBe(400);
  });

  it('N2: isOverdue=false lists the fresh invoices and isOverdue=true lists none (BR-BIL-06)', async () => {
    const notOverdue = await h.get(`/properties/${P.id}/invoices?isOverdue=false`, admin);
    expect(notOverdue.body.items.length).toBe(3);
    const overdue = await h.get(`/properties/${P.id}/invoices?isOverdue=true`, admin);
    expect(overdue.status, JSON.stringify(overdue.body)).toBe(200);
    expect(overdue.body.items).toEqual([]);
  });

  it('N2 / API-08: include=lines embeds the lines on the list; without it the list has no lines key', async () => {
    const withLines = await h.get(`/properties/${P.id}/invoices?include=lines&limit=1`, admin);
    expect(withLines.status).toBe(200);
    expect(withLines.body.items[0].lines.length).toBeGreaterThanOrEqual(1);
    const plain = await h.get(`/properties/${P.id}/invoices?limit=1`, admin);
    expect(plain.body.items[0]).not.toHaveProperty('lines');
  });

  it('N2 / BR-BIL-06: an invoice past its due date is overdue on the list and on its read; a cancelled one is not', async () => {
    const late = await postInvoice(h, admin, P.id, unitBody(P.units['L-001']!));
    expect(late.status).toBe(201);
    h.clock.advanceMs(60 * 24 * 60 * 60 * 1000); // sixty days on: past every default due date
    // The access token of sixty days ago has expired: sign in again, as the clock suite does.
    const later = await freshToken(h, w.alpha.admin);
    try {
      const overdue = await h.get(`/properties/${P.id}/invoices?isOverdue=true`, later);
      expect(overdue.status, JSON.stringify(overdue.body)).toBe(200);
      expect(overdue.body.items.length).toBe(4);
      const one = await h.get(`/properties/${P.id}/invoices/${late.body.id}`, later);
      expect(one.body.isOverdue).toBe(true);
      const cancelled = await cancelInvoice(h, later, P.id, late.body.id, {
        reason: 'Overdue but withdrawn',
        version: 1,
      });
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
      const after = await h.get(`/properties/${P.id}/invoices?isOverdue=true`, later);
      expect(after.body.items.length).toBe(3);
    } finally {
      h.clock.reset();
    }
  });
});

describe('m11 (CLAUDE.md section 10, ADR-0014): free text is kept out of audit rows and stored replays in clear', () => {
  it('m11: a cancellation reason is in no audit row and no stored idempotent response in clear; its replay still returns it', async () => {
    const P = await makeProperty(h, admin, 'Fix Free Text', { unitCodes: ['F-001'] });
    const posted = await postInvoice(h, admin, P.id, unitBody(P.units['F-001']!));
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    const reason = 'Synthetic free-text reason 7731 for the withdrawal';
    const key = `m11-${h.ids.next()}`;
    const first = await cancelInvoice(h, admin, P.id, posted.body.id, { reason, version: 1 }, key);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.cancelReason).toBe(reason);

    const audit = await sql<{ before: unknown; after: unknown }>(
      h,
      `SELECT before, after FROM audit.audit_log WHERE entity_type = 'invoice' AND entity_id = $1 AND action = 'receivables.invoice.cancelled'`,
      [posted.body.id],
    );
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0]), 'the reason is not in the audit row in clear').not.toContain('7731');

    const stored = await sql<{ response: unknown }>(
      h,
      `SELECT response FROM receivables.idempotency_key WHERE tenant_id = $1 AND key = $2`,
      [w.alpha.tenantId, `${w.alpha.admin.userId}:${key}`],
    );
    expect(stored).toHaveLength(1);
    expect(JSON.stringify(stored[0]!.response), 'the stored response carries no reason in clear').not.toContain('7731');

    const replay = await cancelInvoice(h, admin, P.id, posted.body.id, { reason, version: 1 }, key);
    expect(replay.status).toBe(200);
    expect(replay.body.cancelReason, 'a replay returns the first result, reason included').toBe(reason);
    expect(replay.body.version).toBe(first.body.version);
  });
});

describe('m10 / BR-RWA-02: the successor entity numbers from its own new series, prefix and sequence 1', () => {
  it('m10: after the change takes effect, the first invoice of the successor carries its prefix and number 000001', async () => {
    // The change comes before any posting: an open balance would block it (OQ-04, OQ-67).
    const P = await makeProperty(h, admin, 'Fix Successor', { unitCodes: ['S-001'] });
    const [first] = await sql<{ id: string; version: number }>(
      h,
      `SELECT id, version FROM receivables.collecting_entity WHERE property_id = $1 AND cancelled_at IS NULL ORDER BY effective_from`,
      [P.id],
    );
    const change = await h.req('post', `/properties/${P.id}/collecting-entities`, {
      token: admin,
      body: {
        legalName: 'Fix Successor Trust',
        taxRegistration: '36SUCCE0001Q1Z5',
        bank: BANK,
        invoicePrefix: 'SUC1',
        openingPrefix: 'SUC2',
        replacesEntityId: first!.id,
        replacesVersion: first!.version,
      },
      headers: { 'Idempotency-Key': `m10-${h.ids.next()}` },
    });
    expect(change.status, JSON.stringify(change.body)).toBe(201);
    const successor = change.body.id as string;
    h.clock.advanceMs(2 * 24 * 60 * 60 * 1000); // the change starts tomorrow; two days on it is in force
    try {
      const later = await freshToken(h, w.alpha.admin);
      const after = await postInvoice(h, later, P.id, unitBody(P.units['S-001']!));
      expect(after.status, JSON.stringify(after.body)).toBe(201);
      expect(after.body.collectingEntity.id).toBe(successor);
      expect(after.body.number).toMatch(/^SUC1\/\d{4}\/000001$/);
      const row = await sql<{ collecting_entity_id: string; sequence_no: number }>(
        h,
        `SELECT collecting_entity_id, sequence_no FROM receivables.invoice WHERE id = $1`,
        [after.body.id],
      );
      expect(row[0]).toEqual({ collecting_entity_id: successor, sequence_no: 1 });
      const series = await sql<{ prefix: string; next_number: number }>(
        h,
        `SELECT prefix, next_number FROM receivables.number_series WHERE property_id = $1 AND collecting_entity_id = $2 AND series = 'invoice'`,
        [P.id, successor],
      );
      expect(series).toEqual([{ prefix: 'SUC1', next_number: 2 }]);
    } finally {
      h.clock.reset();
    }
  });
});

describe('R3 / BR-PRK-08: a parking space is never invoiced on its own (UNIT_NOT_BILLABLE)', () => {
  it('R3: an ad-hoc invoice to a parking space is 422 UNIT_NOT_BILLABLE; nothing is written and no number is taken; a flat still posts', async () => {
    const pid = await createProperty(h, admin, `R3 Invoice ${h.ids.next().slice(-6)}`);
    const fx = await parkingFixture(h, admin, pid, [{ name: 'R3', floors: 'B1..1', positions: 1, spaces: 2 }]);
    const entity = await h.req('post', `/properties/${pid}/collecting-entities`, {
      token: admin,
      body: { legalName: 'R3 Trust', taxRegistration: '36SYNTH0003Q1Z5', bank: BANK },
      headers: { 'Idempotency-Key': `r3-${h.ids.next()}` },
    });
    expect(entity.status, JSON.stringify(entity.body)).toBe(201);
    const spaceId = Object.values(fx.spaces)[0]!;
    const flatId = Object.values(fx.flats)[0]!;
    const before = await counts(pid);
    const refused = await postInvoice(h, admin, pid, unitBody(spaceId));
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(refused.body.error.code).toBe('UNIT_NOT_BILLABLE');
    expect(await counts(pid)).toEqual(before);
    const accounts = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.billable_account WHERE property_id = $1 AND unit_id = $2`,
      [pid, spaceId],
    );
    expect(accounts[0]!.n).toBe('0');
    const flat = await postInvoice(h, admin, pid, unitBody(flatId));
    expect(flat.status, JSON.stringify(flat.body)).toBe(201);
  });
});
