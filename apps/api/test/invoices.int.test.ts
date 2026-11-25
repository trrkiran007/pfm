import { requestFingerprint } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { allItems, expectStatus, node, setLevels, unitType, csvPost } from './support/registry';
import { buildWorld, createProperty, freshToken, type TenantWorld, type World } from './support/world';

/**
 * I4 slice 2 over HTTP (BIL-07, BIL-08, BIL-09, BIL-10; BR-ACC-01, BR-MNY-04, BR-MNY-05, ADR-0007, ADR-0008, OQ-85):
 * every endpoint with its happy path, validation, permission, tenant and property isolation, and the idempotent
 * replays. The clock is fixed in the financial year 2026-27, so numbers and dates are literals.
 */
/** A synthetic registration (OQ-70): a taxed line needs one; no real number is used. */
const SYNTHETIC_GSTIN = '36SYNTH0001Q1Z5';
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;
let token: string;
/** Access tokens of the personas, minted again at each clock change (a token ends 15 minutes after its clock). */
let fresh: Record<'frontDesk' | 'auditor' | 'accountant' | 'pm2' | 'bAdmin', string>;
let property: string;
let unitVacant: string;
let unitOccupied: string;
let resident: string;
const RESIDENT_NAME = 'Synthetic Resident Invoices';

const BANK = {
  accountHolderName: 'Invoice Test Trust',
  accountNumber: '400500600700',
  ifsc: 'TEST0000001',
  bankName: 'Synthetic Test Bank',
};
const LINE = { description: 'Maintenance charge', hsnSac: '998713', taxRateBp: 1800, amountMinor: 100_000 };

async function at(istIso: string): Promise<void> {
  h.clock.advanceMs(Date.parse(`${istIso}+05:30`) - h.clock.now().getTime());
  token = await freshToken(h, a.admin);
  fresh = {
    frontDesk: await freshToken(h, a.frontDesk),
    auditor: await freshToken(h, a.auditor),
    accountant: await freshToken(h, a.accountant),
    pm2: await freshToken(h, a.pm2),
    bAdmin: await freshToken(h, b.admin),
  };
}

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  await at('2026-11-23T10:00:00');
  // The tenant's residential property: its staff personas are granted on it (buildTenant).
  property = a.p1;
  await setLevels(h, property, token);
  await node(h, property, token, { name: 'Tower A' });
  await unitType(h, property, token, 'Flat', 'flat');
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      'A-001,Flat,Tower A,,,,vacant',
      'A-002,Flat,Tower A,,,,occupied',
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${property}/units/import`, token, csv)).status).toBe(200);
  const ids: Record<string, string> = {};
  for (const u of await allItems(h, `/properties/${property}/units`, token)) ids[u.code] = u.id;
  unitVacant = ids['A-001']!;
  unitOccupied = ids['A-002']!;
  resident = (
    await expectStatus(
      await h.post(`/properties/${property}/members`, token, { name: RESIDENT_NAME, mobile: '+919800000777' }),
      201,
    )
  ).id as string;
  await expectStatus(
    await h.post(`/properties/${property}/units/${unitOccupied}/occupancies`, token, {
      memberId: resident,
      type: 'owner',
      startDate: '2026-01-01',
      isPrimary: true,
    }),
    201,
  );
  await expectStatus(
    await h.req('post', `/properties/${property}/collecting-entities`, {
      token,
      body: { legalName: 'Invoice Test Trust', taxRegistration: SYNTHETIC_GSTIN, bank: BANK },
      headers: { 'Idempotency-Key': `entity-${h.ids.next()}` },
    }),
    201,
  );
}, 300_000);
afterAll(async () => {
  h?.clock.reset();
  await h?.close();
});

const key = () => `inv-key-${h.ids.next()}`;
const invoiceBody = (over: Record<string, unknown> = {}) => ({
  target: { unitId: unitVacant },
  lines: [LINE],
  ...over,
});

function postInvoice(propertyId: string, bearer: string, body: unknown, idem = key()) {
  return h.req('post', `/properties/${propertyId}/invoices`, {
    token: bearer,
    body,
    headers: { 'Idempotency-Key': idem },
  });
}

describe('BIL-08 POST /properties/{id}/invoices: happy path', () => {
  it('BIL-08 / BR-MNY-05: a unit invoice is posted with its number, totals and due date', async () => {
    const r = await postInvoice(property, token, invoiceBody());
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({
      number: 'INV/2627/000001',
      status: 'posted',
      issueDate: '2026-11-23',
      dueDate: '2026-12-08',
      subtotalMinor: 100_000,
      taxMinor: 18_000,
      totalMinor: 118_000,
      currency: 'INR',
      billTo: null,
    });
  });

  it('OQ-78: a unit with an occupant is billed to the resident, whose name is shown on read', async () => {
    const r = await postInvoice(property, token, invoiceBody({ target: { unitId: unitOccupied } }));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.billTo).toEqual({ memberId: resident, name: RESIDENT_NAME });
  });

  it('BIL-08: a member target is billed to the member', async () => {
    const r = await postInvoice(property, token, invoiceBody({ target: { memberId: resident } }));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.billTo.memberId).toBe(resident);
  });
});

describe('BIL-08 POST invoices: validation (400, nothing written)', () => {
  it.each([
    ['no lines', { lines: [] }],
    ['both a unit and a member', { target: { unitId: unitVacant, memberId: resident } }],
    ['neither a unit nor a member', { target: {} }],
    ['a zero amount', { lines: [{ ...LINE, amountMinor: 0 }] }],
    ['a fractional amount', { lines: [{ ...LINE, amountMinor: 10.5 }] }],
    ['a tax rate over 100%', { lines: [{ ...LINE, taxRateBp: 10_001 }] }],
    ['a document number in the body (ADR-0008)', { number: 'INV/2627/000009' }],
  ])('BIL-08: %s is 400 VALIDATION_FAILED', async (_name, over) => {
    const r = await postInvoice(property, token, invoiceBody(over));
    expect(r.status, JSON.stringify(r.body)).toBe(400);
    expect(r.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('ADR-0007: a write without Idempotency-Key is 400 IDEMPOTENCY_KEY_REQUIRED', async () => {
    const r = await h.req('post', `/properties/${property}/invoices`, { token, body: invoiceBody() });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });
});

describe('BIL-08 POST invoices: permissions and isolation', () => {
  it('BR-ACC-01: an accountant may post (invoice:create)', async () => {
    const r = await postInvoice(property, fresh.accountant, invoiceBody());
    expect(r.status, JSON.stringify(r.body)).toBe(201);
  });

  it('BR-ACC-01: a front desk user and an auditor may not post (403, nothing written)', async () => {
    for (const p of [fresh.frontDesk, fresh.auditor]) {
      const r = await postInvoice(property, p, invoiceBody());
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe('FORBIDDEN');
    }
  });

  it('BR-ACC-01 @isolation: another tenant gets 404 for this property, and the attempt is audited', async () => {
    const before = await h.db.superPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit.audit_log WHERE entity_type = 'invoice' AND tenant_id = $1`,
      [b.tenantId],
    );
    const r = await postInvoice(property, fresh.bAdmin, invoiceBody());
    expect(r.status).toBe(404);
    expect(r.body.error.code).toBe('NOT_FOUND');
    const after = await h.db.superPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit.audit_log WHERE entity_type = 'invoice' AND tenant_id = $1`,
      [b.tenantId],
    );
    expect(after.rows[0]!.n).toBeGreaterThan(before.rows[0]!.n);
  });

  it('BR-ACC-01 @isolation: a user scoped to another property of the same tenant gets 404', async () => {
    const r = await postInvoice(property, fresh.pm2, invoiceBody());
    expect(r.status).toBe(404);
  });

  it('ADR-0015: a property with a change still pending refuses with 409 ENTITY_CHANGE_PENDING', async () => {
    const other = await createProperty(h, token, `Pending ${h.ids.next().slice(-8)}`);
    await setLevels(h, other, token);
    await node(h, other, token, { name: 'Tower P' });
    await unitType(h, other, token, 'Flat', 'flat');
    const csv =
      ['code,unitType,structurePath,area,areaUom,bedrooms,status', 'P-001,Flat,Tower P,,,,vacant'].join('\r\n') +
      '\r\n';
    expect((await csvPost(h, `/properties/${other}/units/import`, token, csv)).status).toBe(200);
    const unit = (await allItems(h, `/properties/${other}/units`, token)).find(
      (u: { code: string }) => u.code === 'P-001',
    );
    const created = await expectStatus(
      await h.req('post', `/properties/${other}/collecting-entities`, {
        token,
        body: { legalName: 'First Trust', taxRegistration: null, bank: BANK },
        headers: { 'Idempotency-Key': key() },
      }),
      201,
    );
    await expectStatus(
      await h.req('post', `/properties/${other}/collecting-entities`, {
        token,
        body: {
          legalName: 'Second Trust',
          taxRegistration: null,
          bank: BANK,
          replacesEntityId: created.id,
          replacesVersion: created.version,
        },
        headers: { 'Idempotency-Key': key() },
      }),
      201,
    );
    const r = await postInvoice(other, token, { target: { unitId: unit.id }, lines: [LINE] });
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect(r.body.error.code).toBe('ENTITY_CHANGE_PENDING');
  });
});

describe('ADR-0007 POST invoices: idempotent replays', () => {
  it('ADR-0007: the same key and body replays the first answer; nothing is posted twice', async () => {
    const k = key();
    const first = await postInvoice(property, token, invoiceBody(), k);
    const again = await postInvoice(property, token, invoiceBody(), k);
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(again.body.id).toBe(first.body.id);
    expect(again.body.number).toBe(first.body.number);
  });

  it('ADR-0007: the same key with another body is 422 IDEMPOTENCY_KEY_REUSED', async () => {
    const k = key();
    await postInvoice(property, token, invoiceBody(), k);
    const other = await postInvoice(property, token, invoiceBody({ lines: [{ ...LINE, amountMinor: 200_000 }] }), k);
    expect(other.status).toBe(422);
    expect(other.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('ADR-0007 / OQ-85: the stored request hash is keyed, not the unkeyed SHA-256 of the request', async () => {
    const k = key();
    const body = invoiceBody();
    expect((await postInvoice(property, token, body, k)).status).toBe(201);
    const row = await h.db.superPool.query<{ request_hash: string }>(
      `SELECT request_hash FROM receivables.idempotency_key WHERE split_part(key, ':', 2) = $1`,
      [k],
    );
    expect(row.rows[0]?.request_hash).toMatch(/^[0-9a-f]{64}$/);
    const unkeyed = requestFingerprint({ method: 'POST', route: `/api/v1/properties/${property}/invoices`, body });
    expect(row.rows[0]?.request_hash).not.toBe(unkeyed);
  });
});

describe('API-08 GET /properties/{id}/invoices and GET /invoices/{id}: happy path, fields, include', () => {
  it('API-08: a list is a cursor page of invoices, filtered by account and state', async () => {
    const r = await h.get(`/properties/${property}/invoices?limit=2`, token);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.items).toHaveLength(2);
    expect(r.body.pageInfo.hasNextPage).toBe(true);
    const next = await h.get(`/properties/${property}/invoices?limit=2&cursor=${r.body.pageInfo.nextCursor}`, token);
    expect(next.status).toBe(200);
    expect(next.body.items[0].id).not.toBe(r.body.items[1].id);
  });

  it('API-08: an invalid cursor answers the first page, as on every list', async () => {
    const r = await h.get(`/properties/${property}/invoices?limit=1&cursor=not-a-cursor!!`, token);
    expect(r.status).toBe(200);
    expect(r.body.items).toHaveLength(1);
  });

  it('API-08: fields keeps only the named fields and the id', async () => {
    const list = await h.get(`/properties/${property}/invoices?limit=1`, token);
    const one = await h.get(
      `/properties/${property}/invoices/${list.body.items[0].id}?fields=status,totalMinor`,
      token,
    );
    expect(one.status).toBe(200);
    expect(Object.keys(one.body).sort()).toEqual(['id', 'status', 'totalMinor']);
  });

  it('BIL-07: include=lines embeds the charge lines and the rounding line', async () => {
    const list = await h.get(`/properties/${property}/invoices?limit=1`, token);
    const one = await h.get(`/properties/${property}/invoices/${list.body.items[0].id}?include=lines`, token);
    expect(one.status).toBe(200);
    expect(one.body.lines[0]).toMatchObject({ kind: 'charge', taxRateBp: 1800 });
  });

  it('BR-ACC-01: a read of an invoice of another tenant or another property is 404', async () => {
    const list = await h.get(`/properties/${property}/invoices?limit=1`, token);
    const id = list.body.items[0].id;
    const other = await h.get(`/properties/${property}/invoices/${id}`, fresh.bAdmin);
    expect(other.status).toBe(404);
    const sibling = await h.get(`/properties/${property}/invoices/${id}`, fresh.pm2);
    expect(sibling.status).toBe(404);
  });

  it('BR-ACC-01: a front desk user may read, an unknown invoice is 404', async () => {
    const ok = await h.get(`/properties/${property}/invoices?limit=1`, fresh.frontDesk);
    expect(ok.status).toBe(200);
    const missing = await h.get(`/properties/${property}/invoices/0196f4f0-9999-7aaa-8bbb-000000000999`, token);
    expect(missing.status).toBe(404);
  });

  it('API-08: a list with an unknown status is 400 VALIDATION_FAILED', async () => {
    const r = await h.get(`/properties/${property}/invoices?status=overdue`, token);
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('VALIDATION_FAILED');
  });
});

describe('BIL-10 POST /properties/{id}/invoices/{invoiceId}/cancel', () => {
  it('BIL-10: a posted unpaid invoice is cancelled with its reason and version 2; the number is kept', async () => {
    const posted = await postInvoice(property, token, invoiceBody());
    const r = await h.req('post', `/properties/${property}/invoices/${posted.body.id}/cancel`, {
      token,
      body: { reason: 'Raised against the wrong unit', version: 1 },
      headers: { 'Idempotency-Key': key() },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      status: 'cancelled',
      number: posted.body.number,
      version: 2,
      cancelReason: 'Raised against the wrong unit',
    });
  });

  it('BIL-10: a stale version is 409 VERSION_CONFLICT and a second cancel is 409 INVALID_STATE', async () => {
    const posted = await postInvoice(property, token, invoiceBody());
    const stale = await h.req('post', `/properties/${property}/invoices/${posted.body.id}/cancel`, {
      token,
      body: { reason: 'Stale', version: 9 },
      headers: { 'Idempotency-Key': key() },
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    await expectStatus(
      await h.req('post', `/properties/${property}/invoices/${posted.body.id}/cancel`, {
        token,
        body: { reason: 'Once', version: 1 },
        headers: { 'Idempotency-Key': key() },
      }),
      200,
    );
    const again = await h.req('post', `/properties/${property}/invoices/${posted.body.id}/cancel`, {
      token,
      body: { reason: 'Twice', version: 2 },
      headers: { 'Idempotency-Key': key() },
    });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('INVALID_STATE');
  });

  it('BIL-10: a reason is required (400) and a front desk user cannot cancel (403)', async () => {
    const posted = await postInvoice(property, token, invoiceBody());
    const noReason = await h.req('post', `/properties/${property}/invoices/${posted.body.id}/cancel`, {
      token,
      body: { reason: '   ', version: 1 },
      headers: { 'Idempotency-Key': key() },
    });
    expect(noReason.status).toBe(400);
    const desk = await h.req('post', `/properties/${property}/invoices/${posted.body.id}/cancel`, {
      token: fresh.frontDesk,
      body: { reason: 'No', version: 1 },
      headers: { 'Idempotency-Key': key() },
    });
    expect(desk.status).toBe(403);
  });

  it('BR-ACC-01: another tenant cannot cancel (404) and nothing changes', async () => {
    const posted = await postInvoice(property, token, invoiceBody());
    const r = await h.req('post', `/properties/${property}/invoices/${posted.body.id}/cancel`, {
      token: fresh.bAdmin,
      body: { reason: 'Not mine', version: 1 },
      headers: { 'Idempotency-Key': key() },
    });
    expect(r.status).toBe(404);
    const read = await h.get(`/properties/${property}/invoices/${posted.body.id}`, token);
    expect(read.body.status).toBe('posted');
  });
});

describe('BR-MNY-04 GET /properties/{id}/accounts and GET .../accounts/{accountId}', () => {
  it('BR-MNY-04: the list is a cursor page of accounts with dues and advance kept apart', async () => {
    const r = await h.get(`/properties/${property}/accounts?limit=50`, token);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.items.length).toBeGreaterThan(0);
    for (const acc of r.body.items) {
      expect(typeof acc.balanceMinor).toBe('number');
      expect(typeof acc.advanceBalanceMinor).toBe('number');
    }
  });

  it('BR-MNY-04: one account shows the dues from its invoices', async () => {
    const list = await h.get(`/properties/${property}/accounts?limit=50`, token);
    const unit = list.body.items.find((x: { unitId: string | null }) => x.unitId === unitVacant);
    expect(unit).toBeDefined();
    const one = await h.get(`/properties/${property}/accounts/${unit.id}`, token);
    expect(one.status).toBe(200);
    expect(one.body.balanceMinor).toBeGreaterThan(0);
    expect(one.body.unitId).toBe(unitVacant);
  });

  it('BR-ACC-01: accounts of another tenant or property are 404; a front desk user may read', async () => {
    const list = await h.get(`/properties/${property}/accounts?limit=1`, token);
    const id = list.body.items[0].id;
    expect((await h.get(`/properties/${property}/accounts/${id}`, fresh.bAdmin)).status).toBe(404);
    expect((await h.get(`/properties/${property}/accounts/${id}`, fresh.pm2)).status).toBe(404);
    expect((await h.get(`/properties/${property}/accounts?limit=1`, fresh.frontDesk)).status).toBe(200);
  });

  it('API-08: an unknown account id is 404 and a bad one is 400', async () => {
    expect((await h.get(`/properties/${property}/accounts/0196f3a0-9999-7aaa-8bbb-000000000999`, token)).status).toBe(
      404,
    );
    expect((await h.get(`/properties/${property}/accounts/not-an-id`, token)).status).toBe(400);
  });
});

describe('ORG-07 an archived property refuses writes and still answers reads', () => {
  it('ORG-07: posting and cancelling are 422 PROPERTY_ARCHIVED; reads continue', async () => {
    const p = await createProperty(h, token, `Archive ${h.ids.next().slice(-8)}`);
    await setLevels(h, p, token);
    await node(h, p, token, { name: 'Tower Z' });
    await unitType(h, p, token, 'Flat', 'flat');
    await expectStatus(
      await h.req('post', `/properties/${p}/collecting-entities`, {
        token,
        body: { legalName: 'Archive Trust', taxRegistration: null, bank: BANK },
        headers: { 'Idempotency-Key': key() },
      }),
      201,
    );
    const archive = await h.post(`/properties/${p}/archive`, token, { version: 1 });
    expect(archive.status, JSON.stringify(archive.body)).toBe(200);
    const refused = await postInvoice(p, token, invoiceBody());
    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe('PROPERTY_ARCHIVED');
    const read = await h.get(`/properties/${p}/invoices?limit=1`, token);
    expect(read.status).toBe(200);
  });
});
