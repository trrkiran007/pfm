import { PaymentService, type RecordOfflinePaymentInput } from '@propsquare/application-receivables';
import { InvoiceReconciliation } from '@propsquare/application-receivables/system-entry';
import { UuidV7Generator } from '@propsquare/platform';
import type { Actor, LocalDate } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgReceiptTokenRenderReader, ReceiptTokenVault } from '../src/receipt-tokens';
import { startDb, type TestDb } from './support/db';
import { BANK, makeWorld, RECEIVABLES_KEY, value, type TestWorld } from './support/world';

/**
 * I5 slice 2 fix pass over PostgreSQL as ps_app with RLS: F1 (OQ-120, RCT-08: the sealed token copy, key versions, the
 * renderer-only read), F3 (architect M3: an unsettled payment blocks an entity change; the receipt's entity is the
 * payment's), F4 (architect M4: a pending manual allocation validated at record, ALLOCATION_STALE at confirm, the audited
 * override), F6 (OQ-122), F7 (OQ-123: the posting day dates the receipt and the ledger), F9 (architect m4 and m10:
 * column grants, receipt checks, payment reconciliation) and F11 (OQ-125: a repeated non-cash reference is a warning).
 * Synthetic data only.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const IST_DAY = '2026-11-23T10:00:00';
const LINE = { description: 'Maintenance charge', hsnSac: '998713', taxRateBp: 1800, amountMinor: 100_000 };

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const vault = new ReceiptTokenVault(RECEIVABLES_KEY);
const noFacts = { consumerFacts: async () => ({ memberId: null, activeUnitIds: new Set<string>() }) };
let keySeq = 0;
const key = () => `fix-${ids.next()}-${++keySeq}`;
const idem = (k = key()) => ({ key: k, requestHash: `h-${k}` });

interface Fixture {
  readonly w: TestWorld;
  readonly property: string;
  readonly entityId: string;
  readonly entityVersion: number;
  readonly unit: string;
  readonly svc: PaymentService;
  readonly staff: (role: 'ACCOUNTANT' | 'FRONT_DESK' | 'PROPERTY_MANAGER' | 'TENANT_ADMIN') => Actor;
}

async function fixture(w: TestWorld = makeWorld(db, IST_DAY), tokens = vault): Promise<Fixture> {
  const property = w.property();
  const created = value(await w.create(property)).body;
  const unit = ids.next();
  w.parties.unitRows.push({ tenantId: w.tenant, propertyId: property, id: unit, status: 'vacant' });
  return {
    w,
    property,
    entityId: created.id,
    entityVersion: created.version,
    unit,
    svc: new PaymentService(w.deps, tokens, noFacts),
    staff: (role) => w.actor(role, role === 'TENANT_ADMIN' ? null : property),
  };
}

async function invoice(f: Fixture, unit = f.unit) {
  const k = key();
  return value(
    await f.w.svc.invoices.create(
      f.w.admin,
      f.property,
      { target: { unitId: unit }, lines: [{ ...LINE }] },
      { key: k, requestHash: `h-${k}` },
      f.w.meta,
    ),
  ).body;
}

async function rows<T extends Record<string, unknown>>(text: string, params: unknown[] = []) {
  return (await db.superPool.query(text, params)).rows as T[];
}

const accountId = async (property: string, unit: string) =>
  (
    await rows<{ id: string }>(`SELECT id FROM receivables.billable_account WHERE property_id = $1 AND unit_id = $2`, [
      property,
      unit,
    ])
  )[0]!.id;

const input = (account: string, over: Partial<RecordOfflinePaymentInput> = {}): RecordOfflinePaymentInput => ({
  accountId: account,
  mode: 'cash',
  amountMinor: 50_000n,
  paymentDate: '2026-11-23' as LocalDate,
  reference: null,
  bankName: null,
  allocations: null,
  ...over,
});

const record = (f: Fixture, actor: Actor, i: RecordOfflinePaymentInput) =>
  f.svc.recordOffline(actor, f.property, i, idem(), f.w.meta);

/** Front-desk cash above the default limit (2,000,000 paise): pending an accountant. */
async function pendingCash(f: Fixture, account: string, over: Partial<RecordOfflinePaymentInput> = {}) {
  const r = value(await record(f, f.staff('FRONT_DESK'), input(account, { amountMinor: 2_500_000n, ...over })));
  expect(r.body.state).toBe('pending_confirmation');
  return r.body;
}

const sqlState = async (p: Promise<unknown>): Promise<{ code?: string; message?: string }> => {
  try {
    await p;
    return {};
  } catch (e) {
    return e as { code?: string; message?: string };
  }
};

describe('OQ-120 / RCT-08 / ADR-0008 the receipt token: HMAC and a sealed copy, each with its key version', () => {
  it('OQ-120: a receipt keeps the HMAC (version 1) and a sealed copy (version 1); the renderer unseals a token that verifies', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(await record(f, f.staff('ACCOUNTANT'), input(account)));
    const [row] = await rows<{
      token_hmac: Buffer;
      verification_hmac_key_version: number;
      verification_sealed: Buffer | null;
      verification_seal_key_version: number | null;
    }>(
      `SELECT token_hmac, verification_hmac_key_version, verification_sealed, verification_seal_key_version FROM receivables.receipt WHERE id = $1`,
      [r.body.receipt!.id],
    );
    expect(row!.verification_hmac_key_version).toBe(1);
    expect(row!.verification_seal_key_version).toBe(1);
    expect(row!.verification_sealed).not.toBeNull();
    expect(Buffer.compare(row!.verification_sealed!, row!.token_hmac)).not.toBe(0);
    const reader = new PgReceiptTokenRenderReader(db.appPool, vault);
    const token = await reader.tokenForRender({ tenantId: f.w.tenant, propertyId: f.property }, r.body.receipt!.id);
    expect(token).toMatch(/^[A-Za-z0-9_-]{22,}$/);
    // Verification is by the HMAC under the recorded version, never by unsealing.
    expect(vault.verify(token!, new Uint8Array(row!.token_hmac), row!.verification_hmac_key_version)).toBe(true);
    expect(vault.verify(`${token}x`, new Uint8Array(row!.token_hmac), 1)).toBe(false);
    // The token never reaches a response, an event or an audit row.
    const events = await rows<{ payload: unknown }>(
      `SELECT payload FROM receivables.outbox_event WHERE property_id = $1`,
      [f.property],
    );
    const audit = await rows<{ after: unknown }>(`SELECT after FROM audit.audit_log WHERE property_id = $1`, [
      f.property,
    ]);
    for (const text of [JSON.stringify(r.body), JSON.stringify(events), JSON.stringify(audit)]) {
      expect(text).not.toContain(token!);
      expect(text).not.toMatch(/sealed|hmac/i);
    }
  });

  it('OQ-120: the renderer reads only its own tenant and property; another tenant gets nothing', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(await record(f, f.staff('ACCOUNTANT'), input(account)));
    const reader = new PgReceiptTokenRenderReader(db.appPool, vault);
    expect(
      await reader.tokenForRender({ tenantId: ids.next(), propertyId: f.property }, r.body.receipt!.id),
    ).toBeNull();
    expect(
      await reader.tokenForRender({ tenantId: f.w.tenant, propertyId: ids.next() }, r.body.receipt!.id),
    ).toBeNull();
  });

  it('OQ-120: after a key rotation a version 1 receipt still unseals and verifies; a new receipt carries version 2', async () => {
    const w = makeWorld(db, IST_DAY);
    const f1 = await fixture(w);
    await invoice(f1);
    const account = await accountId(f1.property, f1.unit);
    const old = value(await record(f1, f1.staff('ACCOUNTANT'), input(account)));
    const rotated = new ReceiptTokenVault(Buffer.alloc(32, 21), 2, new Map([[1, RECEIVABLES_KEY]]));
    const svc2 = new PaymentService(w.deps, rotated, noFacts);
    const next = value(
      await svc2.recordOffline(
        f1.staff('ACCOUNTANT'),
        f1.property,
        input(account, { amountMinor: 1_000n }),
        idem(),
        w.meta,
      ),
    );
    const stored = await rows<{
      id: string;
      token_hmac: Buffer;
      verification_hmac_key_version: number;
      verification_seal_key_version: number;
    }>(
      `SELECT id, token_hmac, verification_hmac_key_version, verification_seal_key_version FROM receivables.receipt WHERE property_id = $1 ORDER BY sequence_no`,
      [f1.property],
    );
    expect(stored.map((s) => [s.verification_hmac_key_version, s.verification_seal_key_version])).toEqual([
      [1, 1],
      [2, 2],
    ]);
    const reader = new PgReceiptTokenRenderReader(db.appPool, rotated);
    for (const [id, s] of [
      [old.body.receipt!.id, stored[0]!],
      [next.body.receipt!.id, stored[1]!],
    ] as const) {
      const token = await reader.tokenForRender({ tenantId: w.tenant, propertyId: f1.property }, id);
      expect(rotated.verify(token!, new Uint8Array(s.token_hmac), s.verification_hmac_key_version)).toBe(true);
    }
  });

  it('OQ-120 / BR-MNY-03: the token columns are fixed for every role, and ps_app may not update them at all', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(await record(f, f.staff('ACCOUNTANT'), input(account)));
    const id = r.body.receipt!.id;
    for (const column of ['verification_sealed', 'verification_seal_key_version', 'verification_hmac_key_version']) {
      const asApp = await sqlState(
        db.appPool.query(`UPDATE receivables.receipt SET ${column} = NULL WHERE id = $1`, [id]),
      );
      expect(asApp.code, `ps_app ${column}`).toBe('42501');
      const asOwner = await sqlState(
        db.superPool.query(`UPDATE receivables.receipt SET ${column} = NULL WHERE id = $1`, [id]),
      );
      expect(asOwner.code, `owner ${column}`).toBe('23514');
    }
  });

  it('OQ-120: a new receipt without a sealed copy or key versions is refused by the database', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    value(await record(f, f.staff('ACCOUNTANT'), input(account)));
    const waiting = await pendingCash(f, account);
    const res = await sqlState(
      db.superPool.query(
        `INSERT INTO receivables.receipt (id, tenant_id, property_id, payment_id, account_id, collecting_entity_id, number_series_id,
           sequence_no, number, financial_year, state, amount_minor, issue_date, issued_at, token_hmac)
         SELECT $2::uuid, r.tenant_id, r.property_id, $1, r.account_id, r.collecting_entity_id, r.number_series_id, 999,
                'RCT/2627/000999', r.financial_year, 'issued', 2500000, r.issue_date, now(), decode(md5($2::uuid::text), 'hex')
           FROM receivables.receipt r WHERE r.property_id = $3 LIMIT 1`,
        [waiting.id, ids.next(), f.property],
      ),
    );
    expect(res.code, res.message).toBe('23514');
    expect(res.message).toMatch(/sealed|key version/);
  });
});

describe('architect M3 / OQ-67 / RWA-01 the collecting entity and an unsettled payment', () => {
  it('M3: an entity change is ENTITY_CHANGE_BLOCKED (unsettled_payment) while a payment waits for confirmation', async () => {
    const f = await fixture();
    const account = (await accountIdOfFreshUnit(f))!;
    await pendingCash(f, account);
    const change = await f.w.create(f.property, {
      legalName: 'Successor Synthetic Trust',
      bank: BANK,
      replacesEntityId: f.entityId,
      replacesVersion: f.entityVersion,
    });
    expect(change.ok).toBe(false);
    if (!change.ok) {
      expect(change.error.code).toBe('ENTITY_CHANGE_BLOCKED');
      expect(JSON.stringify(change.error.details)).toContain('unsettled_payment');
    }
  });

  it("M3 / BR-RWA-01: the database refuses a receipt whose collecting entity, amount or series is not its payment's", async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    value(await record(f, f.staff('ACCOUNTANT'), input(account)));
    const waiting = await pendingCash(f, account);
    const insert = (over: { amount?: string; entity?: string; series?: string }) =>
      sqlState(
        db.superPool.query(
          `INSERT INTO receivables.receipt (id, tenant_id, property_id, payment_id, account_id, collecting_entity_id, number_series_id,
             sequence_no, number, financial_year, state, amount_minor, issue_date, issued_at, token_hmac, verification_hmac_key_version,
             verification_sealed, verification_seal_key_version)
           SELECT $2::uuid, r.tenant_id, r.property_id, $1::uuid, r.account_id, COALESCE($5::uuid, r.collecting_entity_id),
                  COALESCE($6::uuid, r.number_series_id), 998, 'RCT/2627/000998', r.financial_year, 'issued', $4::bigint,
                  r.issue_date, now(), decode(md5($2::uuid::text), 'hex'), 1, decode(repeat('cd', 40), 'hex'), 1
             FROM receivables.receipt r WHERE r.property_id = $3 LIMIT 1`,
          [waiting.id, ids.next(), f.property, over.amount ?? '2500000', over.entity ?? null, over.series ?? null],
        ),
      );
    const amount = await insert({ amount: '2500001' });
    expect(amount.code, amount.message).toBe('23514');
    expect(amount.message).toMatch(/amount/);
    const [invoiceSeries] = await rows<{ id: string }>(
      `SELECT id FROM receivables.number_series WHERE property_id = $1 AND series = 'invoice'`,
      [f.property],
    );
    const series = await insert({ series: invoiceSeries!.id });
    expect(series.code, series.message).toBe('23514');
    expect(series.message).toMatch(/series/);
    const other = await secondEntity(f);
    const entity = await insert({ entity: other });
    expect(entity.code, entity.message).toBe('23514');
    expect(entity.message).toMatch(/collecting entity/);
  });
});

/** A billable account for a new unit, created by posting and fully paying nothing: the account of an invoice posted now. */
async function accountIdOfFreshUnit(f: Fixture): Promise<string | undefined> {
  const unit = ids.next();
  f.w.parties.unitRows.push({ tenantId: f.w.tenant, propertyId: f.property, id: unit, status: 'vacant' });
  await invoice(f, unit);
  const account = await accountId(f.property, unit);
  // Settle it so the account holds no balance: only the pending payment then blocks the change.
  value(await record(f, f.staff('ACCOUNTANT'), input(account, { amountMinor: 118_000n })));
  return account;
}

/** Synthetic fixture: a second, later collecting entity row of the property (written as the owner). */
async function secondEntity(f: Fixture): Promise<string> {
  const id = ids.next();
  await db.superPool.query(
    `INSERT INTO receivables.collecting_entity
       SELECT (jsonb_populate_record(e, jsonb_build_object('id', $1::uuid, 'effective_from', '2990-01-01', 'effective_to', NULL, 'cancelled_at', now(),
               'version', 1))).* FROM receivables.collecting_entity e WHERE e.id = $2`,
    [id, f.entityId],
  );
  return id;
}

describe("architect M4 / PAY-06 / OQ-114 a pending payment's manual allocation", () => {
  it("M4: at record, a pending payment naming another account's invoice, a paid invoice or more than is open is 400 and writes nothing", async () => {
    const f = await fixture();
    const mine = await invoice(f);
    const account = await accountId(f.property, f.unit);
    const otherUnit = ids.next();
    f.w.parties.unitRows.push({ tenantId: f.w.tenant, propertyId: f.property, id: otherUnit, status: 'vacant' });
    const theirs = await invoice(f, otherUnit);
    const paid = await invoice(f);
    value(
      await record(
        f,
        f.staff('ACCOUNTANT'),
        input(account, { amountMinor: 118_000n, allocations: [{ invoiceId: paid.id, amountMinor: 118_000n }] }),
      ),
    );
    const [before] = await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.payment WHERE property_id = $1`,
      [f.property],
    );
    for (const [allocations, label] of [
      [[{ invoiceId: theirs.id, amountMinor: 1_000n }], 'foreign account'],
      [[{ invoiceId: paid.id, amountMinor: 1_000n }], 'closed'],
      [[{ invoiceId: mine.id, amountMinor: 118_001n }], 'over the open amount'],
      [[{ invoiceId: ids.next(), amountMinor: 1_000n }], 'unknown'],
    ] as const) {
      const r = await record(f, f.staff('FRONT_DESK'), input(account, { amountMinor: 2_500_000n, allocations }));
      expect(r.ok, label).toBe(false);
      if (!r.ok) expect(r.error.code, label).toBe('VALIDATION_FAILED');
    }
    const [after] = await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.payment WHERE property_id = $1`,
      [f.property],
    );
    expect(after!.n).toBe(before!.n);
  });

  it('M4: a manual allocation that went stale answers 409 ALLOCATION_STALE at confirm and posts nothing', async () => {
    const f = await fixture();
    const target = await invoice(f);
    const account = await accountId(f.property, f.unit);
    const waiting = await pendingCash(f, account, { allocations: [{ invoiceId: target.id, amountMinor: 118_000n }] });
    value(await record(f, f.staff('ACCOUNTANT'), input(account, { amountMinor: 118_000n })));
    const r = await f.svc.confirm(
      f.staff('ACCOUNTANT'),
      f.property,
      waiting.id,
      { version: waiting.version },
      idem(),
      f.w.meta,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('ALLOCATION_STALE');
    const [p] = await rows<{ state: string }>(`SELECT state FROM receivables.payment WHERE id = $1`, [waiting.id]);
    expect(p!.state).toBe('pending_confirmation');
  });

  it('M4: the approver may override with oldest_due or a manual list; the override is audited and the recorded intent stays frozen', async () => {
    const f = await fixture();
    const first = await invoice(f);
    const second = await invoice(f);
    const account = await accountId(f.property, f.unit);
    // Back-dated UPI waits for a property manager (no advance remains, so the next invoice stays open).
    const backdated = (amountMinor: bigint, allocations: { invoiceId: string; amountMinor: bigint }[]) =>
      record(
        f,
        f.staff('ACCOUNTANT'),
        input(account, { mode: 'upi', amountMinor, paymentDate: '2026-10-01' as LocalDate, allocations }),
      ).then((r) => value(r).body);
    const a = await backdated(118_000n, [{ invoiceId: second.id, amountMinor: 118_000n }]);
    expect(a.state).toBe('pending_confirmation');
    const viaOldest = value(
      await f.svc.confirm(
        f.staff('PROPERTY_MANAGER'),
        f.property,
        a.id,
        { version: a.version, allocation: 'oldest_due' },
        idem(),
        f.w.meta,
      ),
    );
    expect(viaOldest.body.allocations.map((x) => x.invoiceId)).toEqual([first.id]);
    const third = await invoice(f);
    const b = await backdated(50_000n, [{ invoiceId: third.id, amountMinor: 1_000n }]);
    const viaList = value(
      await f.svc.confirm(
        f.staff('PROPERTY_MANAGER'),
        f.property,
        b.id,
        { version: b.version, allocation: [{ invoiceId: third.id, amountMinor: 50_000n }] },
        idem(),
        f.w.meta,
      ),
    );
    expect(viaList.body.allocations).toMatchObject([{ invoiceId: third.id, amountMinor: 50_000 }]);
    const frozen = await rows<{ manual: unknown }>(
      `SELECT manual_allocation AS manual FROM receivables.payment WHERE id = $1`,
      [b.id],
    );
    expect(frozen[0]!.manual).toEqual([{ invoiceId: third.id, amountMinor: '1000' }]);
    const audit = await rows<{ entity_id: string; after: Record<string, unknown> }>(
      `SELECT entity_id, after FROM audit.audit_log WHERE action = 'receivables.payment.allocation.overridden' AND entity_id = ANY($1::uuid[])
        ORDER BY occurred_at`,
      [[a.id, b.id]],
    );
    expect(new Map(audit.map((x) => [x.entity_id, x.after.mode]))).toEqual(
      new Map([
        [a.id, 'oldest_due'],
        [b.id, 'manual'],
      ]),
    );
  });
});

describe('OQ-122 / BR-PAY-07 a tenant admin and the cash-limit approval', () => {
  it('OQ-122: a tenant admin may reject a cash-limit approval but not confirm it', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const p = await pendingCash(f, account);
    const confirm = await f.svc.confirm(
      f.staff('TENANT_ADMIN'),
      f.property,
      p.id,
      { version: p.version },
      idem(),
      f.w.meta,
    );
    expect(confirm.ok).toBe(false);
    if (!confirm.ok) expect(confirm.error.code).toBe('FORBIDDEN');
    const rejected = value(
      await f.svc.reject(
        f.staff('TENANT_ADMIN'),
        f.property,
        p.id,
        { version: p.version, reason: 'Not received' },
        f.w.meta,
      ),
    );
    expect(rejected).toMatchObject({ state: 'rejected', approvals: [{ kind: 'cash_limit', decision: 'rejected' }] });
  });
});

describe('OQ-123 / BR-MNY-06 / ADR-0015 the posting day dates the receipt and the ledger', () => {
  it('OQ-123: a back-dated payment confirmed in the next financial year is receipted and booked on the confirmation day', async () => {
    const w = makeWorld(db, '2027-03-31T18:00:00');
    const f = await fixture(w);
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const p = value(
      await record(f, f.staff('ACCOUNTANT'), input(account, { mode: 'upi', paymentDate: '2027-02-01' as LocalDate })),
    ).body;
    expect(p.state).toBe('pending_confirmation');
    w.setTime('2027-04-01T09:00:00');
    const posted = value(
      await f.svc.confirm(f.staff('PROPERTY_MANAGER'), f.property, p.id, { version: p.version }, idem(), w.meta),
    ).body;
    expect(posted.paymentDate).toBe('2027-02-01');
    expect(posted.receipt!.number).toMatch(/^RCT\/2728\/000001$/);
    const receipt = value(await f.svc.getReceipt(f.staff('ACCOUNTANT'), f.property, posted.receipt!.id, w.meta));
    expect(receipt).toMatchObject({ issueDate: '2027-04-01', financialYear: 2027, paymentDate: '2027-02-01' });
    const [ledger] = await rows<{ d: string }>(
      `SELECT business_date::text AS d FROM receivables.ledger_entry WHERE ref_id = $1 AND entry_type = 'payment_received'`,
      [p.id],
    );
    expect(ledger!.d).toBe('2027-04-01');
  });
});

describe('architect m10 / m4 / R-01 grants, receipt checks and the payment reconciliation', () => {
  it('m10: ps_app updates only the machine columns of payment and payment_approval', async () => {
    for (const [table, column] of [
      ['payment', 'reference'],
      ['payment', 'amount_minor'],
      ['payment', 'manual_allocation'],
      ['payment_approval', 'kind'],
      ['payment_approval', 'payment_id'],
      ['receipt', 'number'],
      ['receipt', 'amount_minor'],
    ] as const) {
      const r = await sqlState(db.appPool.query(`UPDATE receivables.${table} SET ${column} = ${column} WHERE false`));
      expect(r.code, `${table}.${column}`).toBe('42501');
    }
    for (const [table, column] of [
      ['payment', 'state'],
      ['payment', 'posted_at'],
      ['payment_approval', 'decision'],
      ['payment_approval', 'reason'],
      ['receipt', 'state'],
      ['receipt', 'cancelled_at'],
    ] as const) {
      const r = await sqlState(db.appPool.query(`UPDATE receivables.${table} SET ${column} = ${column} WHERE false`));
      expect(r.code, `${table}.${column}`).toBeUndefined();
    }
  });

  it('R-01: a payment whose allocations and advance do not add up, and a posted payment without its receipt, are findings', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const posted = value(await record(f, f.staff('ACCOUNTANT'), input(account, { amountMinor: 130_000n }))).body;
    const waiting = await pendingCash(f, account);
    const rec = new InvoiceReconciliation({
      uow: f.w.deps.uow,
      ids,
      clock: f.w.deps.clock,
      properties: f.w.deps.properties,
      alerts: { alert: () => undefined },
    });
    expect(await rec.checkProperty(f.w.tenant, f.property, ids.next())).toBe(0);
    // Synthetic corruption written as the owner with the guards switched off for this session only.
    const client = await db.superPool.connect();
    try {
      await client.query(`SET session_replication_role = replica`);
      await client.query(`UPDATE receivables.payment SET amount_minor = amount_minor + 1 WHERE id = $1`, [posted.id]);
      await client.query(`UPDATE receivables.payment SET state = 'success', posted_at = now() WHERE id = $1`, [
        waiting.id,
      ]);
      await client.query(`SET session_replication_role = origin`);
    } finally {
      client.release();
    }
    expect(await rec.checkProperty(f.w.tenant, f.property, ids.next())).toBeGreaterThanOrEqual(2);
    const findings = await rows<{ kind: string; subject_kind: string; subject_id: string }>(
      `SELECT kind, subject_kind, subject_id FROM receivables.reconciliation_finding WHERE property_id = $1 ORDER BY kind`,
      [f.property],
    );
    expect(findings).toEqual(
      expect.arrayContaining([
        { kind: 'payment_allocation_mismatch', subject_kind: 'payment', subject_id: posted.id },
        { kind: 'payment_receipt_mismatch', subject_kind: 'payment', subject_id: waiting.id },
      ]),
    );
  });
});

describe('OQ-125 / PAY-04 a repeated non-cash reference is recorded with a warning', () => {
  it('OQ-125: the same mode and reference (trimmed, any case) lists the earlier payment; cash, another mode and a rejected payment do not', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const first = value(
      await record(f, f.staff('ACCOUNTANT'), input(account, { mode: 'upi', reference: 'UTR-SYNTH-77' })),
    ).body;
    expect(first.duplicateReference).toBeUndefined();
    const second = value(
      await record(
        f,
        f.staff('ACCOUNTANT'),
        input(account, { mode: 'upi', amountMinor: 1_000n, reference: '  utr-synth-77 ' }),
      ),
    ).body;
    expect(second.state).toBe('success');
    expect(second.duplicateReference).toEqual({ paymentIds: [first.id] });
    const transfer = value(
      await record(
        f,
        f.staff('ACCOUNTANT'),
        input(account, { mode: 'bank_transfer', amountMinor: 1_000n, reference: 'UTR-SYNTH-77' }),
      ),
    ).body;
    expect(transfer.duplicateReference).toBeUndefined();
    const cashA = value(
      await record(f, f.staff('ACCOUNTANT'), input(account, { amountMinor: 1_000n, reference: 'C-1' })),
    ).body;
    const cashB = value(
      await record(f, f.staff('ACCOUNTANT'), input(account, { amountMinor: 1_000n, reference: 'C-1' })),
    ).body;
    expect(cashA.duplicateReference).toBeUndefined();
    expect(cashB.duplicateReference).toBeUndefined();
    // A rejected payment is not a match.
    const old = value(
      await record(
        f,
        f.staff('ACCOUNTANT'),
        input(account, { mode: 'demand_draft', reference: 'DD-9', paymentDate: '2026-09-01' as LocalDate }),
      ),
    ).body;
    value(
      await f.svc.reject(
        f.staff('PROPERTY_MANAGER'),
        f.property,
        old.id,
        { version: old.version, reason: 'No' },
        f.w.meta,
      ),
    );
    const fresh = value(
      await record(
        f,
        f.staff('ACCOUNTANT'),
        input(account, { mode: 'demand_draft', amountMinor: 1_000n, reference: 'dd-9' }),
      ),
    ).body;
    expect(fresh.duplicateReference).toBeUndefined();
  });
});
