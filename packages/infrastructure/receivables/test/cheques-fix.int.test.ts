import {
  PaymentService,
  PaymentSettingsService,
  type InstrumentUploadSigner,
  type RecordOfflinePaymentInput,
} from '@propsquare/application-receivables';
import { InvoiceReconciliation } from '@propsquare/application-receivables/system-entry';
import { UuidV7Generator } from '@propsquare/platform';
import type { Actor, LocalDate } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ReceiptTokenVault } from '../src/receipt-tokens';
import { startDb, type TestDb } from './support/db';
import { makeWorld, RECEIVABLES_KEY, value, type TestWorld } from './support/world';

/**
 * I5 slice 3 fix pass over PostgreSQL as ps_app with RLS (PAY-05, E2E-04, BR-MNY-03 to 05, RCT-02, OQ-126, OQ-127, OQ-130,
 * OQ-131, OQ-133, ADR-0011 Addendum B, ADR-0015 Addenda C, E and F; architect M1, M2, m1, m3, m4, m5, m6, m7; contract-tester
 * gaps 2 and 4): a bounce reverses the applied credit of its lot (the month-end case, a partial application, a race with a
 * posting that applies the same lot); an unpostable bounce charge never rolls the bounce back; the waiver and the split skip
 * labels; the duplicate cheque warning; the March-received, April-cleared year boundary; the stored idempotent answers; the
 * database guards of 0059 to 0062 and the reconciliation's receipt-state and provisional checks. BR-MNY-04 after every
 * scenario. Synthetic data only.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const IST_DAY = '2026-11-23T10:00:00';
const TODAY = '2026-11-23' as LocalDate;
const LINE = { description: 'Maintenance charge', hsnSac: '998713', taxRateBp: 1800, amountMinor: 100_000 };

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const vault = new ReceiptTokenVault(RECEIVABLES_KEY);
const noFacts = { consumerFacts: async () => ({ memberId: null, activeUnitIds: new Set<string>() }) };
const stored = new Map<string, { contentType: string; sizeBytes: number }>();
const uploads: InstrumentUploadSigner = {
  presignUpload: async (i) => ({ url: `https://uploads.invalid/${i.key}`, fields: { key: i.key }, expiresAt: 'x' }),
  inspectObject: async (k) => stored.get(k) ?? null,
};
let keySeq = 0;
const key = () => `chqfix-${ids.next()}-${++keySeq}`;
const idem = (k = key()) => ({ key: k, requestHash: `h-${k}` });

interface Fixture {
  readonly w: TestWorld;
  readonly property: string;
  readonly unit: string;
  readonly svc: PaymentService;
  readonly staff: (role: 'ACCOUNTANT' | 'PROPERTY_MANAGER' | 'TENANT_ADMIN' | 'FRONT_DESK') => Actor;
  readonly calls: { units: number; members: number };
}

async function fixture(opts: { credit?: boolean; taxRegistration?: null; start?: string } = {}): Promise<Fixture> {
  const w = makeWorld(db, opts.start ?? IST_DAY);
  const property = w.property();
  value(await w.create(property, opts.taxRegistration === null ? { taxRegistration: null } : {}));
  const unit = ids.next();
  w.parties.unitRows.push({ tenantId: w.tenant, propertyId: property, id: unit, status: 'vacant', code: 'C-101' });
  // OQ-133 (architect m3): count the reads of the other contexts' published facts.
  const calls = { units: 0, members: 0 };
  const units = w.parties.units.bind(w.parties);
  const members = w.parties.members.bind(w.parties);
  w.parties.units = async (...a) => {
    calls.units += 1;
    return units(...a);
  };
  w.parties.members = async (...a) => {
    calls.members += 1;
    return members(...a);
  };
  const f: Fixture = {
    w,
    property,
    unit,
    svc: new PaymentService(w.deps, vault, noFacts, uploads),
    staff: (role) => w.actor(role, role === 'TENANT_ADMIN' ? null : property),
    calls,
  };
  if (opts.credit !== undefined) {
    const settings = new PaymentSettingsService(w.deps);
    const current = value(await settings.get(w.admin, property, w.meta));
    value(await settings.update(w.admin, property, { creditOnReceipt: opts.credit }, current.version, w.meta));
  }
  return f;
}

async function head(f: Fixture, taxRateBp = 0): Promise<string> {
  const id = ids.next();
  await db.superPool.query(
    `INSERT INTO receivables.charge_head (id, tenant_id, property_id, name, tax_rate_bp, hsn_sac, allocation_priority)
     VALUES ($1, $2, $3, $4, $5, $6,
             (SELECT coalesce(max(allocation_priority), 8) + 1 FROM receivables.charge_head WHERE property_id = $3))`,
    [id, f.w.tenant, f.property, `Cheque bounce charge ${id.slice(-6)}`, taxRateBp, taxRateBp > 0 ? '999599' : null],
  );
  return id;
}

/** OQ-103: a live charge head configured as the property's bounce charge (through the settings service). */
async function bounceCharge(f: Fixture, amount = 50_000n): Promise<string> {
  const id = await head(f);
  const settings = new PaymentSettingsService(f.w.deps);
  const now = value(await settings.get(f.w.admin, f.property, f.w.meta));
  value(
    await settings.update(
      f.w.admin,
      f.property,
      { bounceChargeHeadId: id, bounceChargeMinor: amount },
      now.version,
      f.w.meta,
    ),
  );
  return id;
}

async function invoice(
  f: Fixture,
  line: Partial<typeof LINE> = {},
  target: Record<string, string> = { unitId: f.unit },
) {
  const k = key();
  return value(
    await f.w.svc.invoices.create(
      f.w.admin,
      f.property,
      { target, lines: [{ ...LINE, ...line }] },
      { key: k, requestHash: `h-${k}` },
      f.w.meta,
    ),
  ).body;
}

async function rows<T extends Record<string, unknown>>(text: string, params: unknown[] = []) {
  return (await db.superPool.query(text, params)).rows as T[];
}
const accountOf = async (property: string, column: 'unit_id' | 'member_id', id: string) =>
  (
    await rows<{ id: string }>(
      `SELECT id FROM receivables.billable_account WHERE property_id = $1 AND ${column} = $2`,
      [property, id],
    )
  )[0]!.id;

const cheque = (account: string, over: Partial<RecordOfflinePaymentInput> = {}): RecordOfflinePaymentInput => ({
  accountId: account,
  mode: 'cheque',
  amountMinor: 150_000n,
  paymentDate: TODAY,
  reference: null,
  bankName: 'Synthetic Test Bank',
  allocations: null,
  chequeNumber: '000123',
  chequeDate: TODAY,
  ...over,
});
const record = (f: Fixture, i: RecordOfflinePaymentInput, k?: string) =>
  f.svc.recordOffline(f.staff('ACCOUNTANT'), f.property, i, idem(k), f.w.meta);
const status = (
  f: Fixture,
  paymentId: string,
  version: number,
  s: 'deposited' | 'cleared' | 'bounced',
  over: { date?: string; waiveCharge?: boolean; key?: string; actor?: Actor } = {},
) =>
  f.svc.chequeStatus(
    over.actor ?? f.staff('ACCOUNTANT'),
    f.property,
    paymentId,
    {
      version,
      status: s,
      date: over.date ?? TODAY,
      reason: s === 'bounced' ? 'Funds insufficient' : undefined,
      ...(over.waiveCharge !== undefined ? { waiveCharge: over.waiveCharge } : {}),
    },
    idem(over.key),
    f.w.meta,
  );
const bounced = async (f: Fixture, r: { body: { id: string; version: number } }, over = {}) => {
  const d = value(await status(f, r.body.id, r.body.version, 'deposited'));
  return value(await status(f, r.body.id, d.body.version, 'bounced', over));
};

async function expectBooks(f: Fixture, label: string) {
  const accounts = await rows<{ id: string; balance: string; advance: string }>(
    `SELECT id, balance_minor::text AS balance, advance_balance_minor::text AS advance FROM receivables.billable_account
      WHERE property_id = $1`,
    [f.property],
  );
  for (const a of accounts) {
    const [l] = await rows<{ b: string; a: string; neg: string }>(
      `SELECT COALESCE(sum(balance_delta), 0)::text AS b, COALESCE(sum(advance_delta), 0)::text AS a,
              count(*) FILTER (WHERE balance_after < 0 OR advance_after < 0)::text AS neg
         FROM receivables.ledger_entry WHERE account_id = $1`,
      [a.id],
    );
    expect(l!.b, `${label}: balance`).toBe(a.balance);
    expect(l!.a, `${label}: advance`).toBe(a.advance);
    expect(l!.neg, `${label}: no negative running balance`).toBe('0');
  }
  expect(await findings(f), `${label}: reconciliation`).toEqual([]);
}
async function findings(f: Fixture) {
  const rec = new InvoiceReconciliation({
    uow: f.w.deps.uow,
    ids,
    clock: f.w.deps.clock,
    properties: f.w.deps.properties,
    alerts: { alert: () => undefined },
  });
  await rec.checkProperty(f.w.tenant, f.property, ids.next());
  return rows<{ kind: string }>(`SELECT kind FROM receivables.reconciliation_finding WHERE property_id = $1`, [
    f.property,
  ]);
}
const ledgerOf = (account: string) =>
  rows<{ entry_type: string; balance_delta: string; advance_delta: string; business_date: string }>(
    `SELECT entry_type, balance_delta::text AS balance_delta, advance_delta::text AS advance_delta,
            business_date::text AS business_date
       FROM receivables.ledger_entry WHERE account_id = $1 ORDER BY seq`,
    [account],
  );
const invoiceRow = async (id: string) =>
  (
    await rows<{ status: string; paid: string }>(
      `SELECT status, amount_paid_minor::text AS paid FROM receivables.invoice WHERE id = $1`,
      [id],
    )
  )[0]!;
const outboxOf = (aggregate: string) =>
  rows<{ type: string; payload: Record<string, unknown> }>(
    `SELECT type, payload FROM receivables.outbox_event WHERE aggregate_id = $1 ORDER BY id`,
    [aggregate],
  );
const creditRows = (account: string) =>
  rows<{ invoice_id: string; amount: string; reverses: boolean; reason: string | null }>(
    `SELECT invoice_id, amount_minor::text AS amount, reverses_id IS NOT NULL AS reverses, reason
       FROM receivables.credit_application WHERE account_id = $1 ORDER BY created_at, id`,
    [account],
  );
const sqlState = async (p: Promise<unknown>): Promise<{ code?: string; constraint?: string }> => {
  try {
    await p;
    return {};
  } catch (e) {
    return e as { code?: string; constraint?: string };
  }
};

describe('OQ-126 / E2E-04 a bounce reverses the credit its lot gave later invoices', () => {
  it('OQ-126: the month-end case: the cheque paid two invoices, its lot paid most of the next run; the bounce reverses all of it with one cheque_bounced row', async () => {
    const f = await fixture({ credit: true });
    const one = await invoice(f);
    const two = await invoice(f);
    const account = await accountOf(f.property, 'unit_id', f.unit);
    const r = value(await record(f, cheque(account, { amountMinor: 250_000n })));
    const next = await invoice(f); // the month-end posting takes the 14,000 lot (BIL-12)
    expect(await invoiceRow(next.id)).toMatchObject({ status: 'partially_paid', paid: '14000' });
    const b = await bounced(f, r);
    expect(b.body).toMatchObject({ state: 'bounced', allocations: [], receipt: { state: 'cancelled' } });
    for (const inv of [one, two, next]) expect(await invoiceRow(inv.id)).toMatchObject({ status: 'posted', paid: '0' });
    expect((await creditRows(account)).map((c) => [c.invoice_id, c.amount, c.reverses])).toEqual([
      [next.id, '14000', false],
      [next.id, '-14000', true],
    ]);
    expect((await ledgerOf(account)).slice(-1).map((l) => [l.entry_type, l.balance_delta, l.advance_delta])).toEqual([
      ['cheque_bounced', '250000', '0'],
    ]);
    const event = (await outboxOf(r.body.id)).find((e) => e.type === 'receivables.cheque.bounced.v1')!;
    expect(event.payload).toMatchObject({
      creditReversedMinor: '14000',
      creditInvoices: [{ invoiceId: next.id, amountMinor: '14000', state: 'posted' }],
      advanceReversedMinor: '14000',
    });
    await expectBooks(f, 'month-end');
  });

  it('OQ-126: a partial application: the invoice the lot partly covered is reopened, the rest of the lot reversed with it', async () => {
    const f = await fixture({ credit: true });
    await invoice(f);
    const account = await accountOf(f.property, 'unit_id', f.unit);
    const r = value(await record(f, cheque(account, { amountMinor: 200_000n })));
    const small = await invoice(f, { taxRateBp: 0, amountMinor: 20_000 }); // takes 20,000 of the 82,000 lot
    expect(await invoiceRow(small.id)).toMatchObject({ status: 'paid', paid: '20000' });
    await bounced(f, r);
    expect(await invoiceRow(small.id)).toMatchObject({ status: 'posted', paid: '0' });
    expect((await ledgerOf(account)).slice(-1).map((l) => [l.entry_type, l.balance_delta, l.advance_delta])).toEqual([
      ['cheque_bounced', '138000', '-62000'],
    ]);
    await expectBooks(f, 'partial application');
  });

  it('@concurrency OQ-126 / ADR-0015: a bounce racing a posting that applies the same lot: one waits for the other on the account lock; the books balance either way', async () => {
    const f = await fixture({ credit: true });
    await invoice(f);
    const account = await accountOf(f.property, 'unit_id', f.unit);
    const r = value(await record(f, cheque(account, { amountMinor: 200_000n })));
    const d = value(await status(f, r.body.id, r.body.version, 'deposited'));
    const k = key();
    const [b, posted] = await Promise.all([
      status(f, r.body.id, d.body.version, 'bounced'),
      f.w.svc.invoices.create(
        f.w.admin,
        f.property,
        { target: { unitId: f.unit }, lines: [{ ...LINE, taxRateBp: 0, amountMinor: 20_000 }] },
        { key: k, requestHash: `h-${k}` },
        f.w.meta,
      ),
    ]);
    expect(b.ok, JSON.stringify(b)).toBe(true);
    expect(posted.ok, JSON.stringify(posted)).toBe(true);
    if (posted.ok) expect(await invoiceRow(posted.value.body.id)).toMatchObject({ status: 'posted', paid: '0' });
    await expectBooks(f, 'race');
  });
});

describe('OQ-127 an unpostable bounce charge never rolls the bounce back', () => {
  it('OQ-127 (contract-tester probe): a taxed bounce head with an entity without a tax registration: the bounce commits, charge_not_postable, an alert, nothing of the charge written', async () => {
    const f = await fixture({ credit: true, taxRegistration: null });
    const taxed = await head(f, 1800);
    // The configuration predates the settings refusal (configured directly, as the probe found it).
    await db.superPool.query(
      `UPDATE receivables.property_billing SET bounce_charge_head_id = $1, bounce_charge_minor = 50000 WHERE property_id = $2`,
      [taxed, f.property],
    );
    const inv = await invoice(f, { taxRateBp: 0 });
    const account = await accountOf(f.property, 'unit_id', f.unit);
    const r = value(await record(f, cheque(account, { amountMinor: 100_000n })));
    const before = await rows(`SELECT id FROM receivables.invoice WHERE property_id = $1`, [f.property]);
    const b = await bounced(f, r);
    expect(b.body.state).toBe('bounced');
    expect(b.body.cheque!.history.at(-1)).toMatchObject({
      bounceChargeOutcome: 'charge_not_postable',
      bounceChargeInvoiceId: null,
    });
    expect(await invoiceRow(inv.id)).toMatchObject({ status: 'posted', paid: '0' });
    expect(await rows(`SELECT id FROM receivables.invoice WHERE property_id = $1`, [f.property])).toEqual(before);
    const alert = (await outboxOf(r.body.id)).find((e) => e.type === 'receivables.cheque.bounce-charge-skipped.v1');
    expect(alert?.payload).toMatchObject({ outcome: 'charge_not_postable', errorCode: 'TAX_REGISTRATION_REQUIRED' });
    await expectBooks(f, 'charge not postable');
  });

  it('OQ-127: saving a taxed bounce-charge head for a collecting entity without a tax registration is TAX_REGISTRATION_REQUIRED', async () => {
    const f = await fixture({ taxRegistration: null });
    const taxed = await head(f, 1800);
    const settings = new PaymentSettingsService(f.w.deps);
    const now = value(await settings.get(f.w.admin, f.property, f.w.meta));
    const r = await settings.update(
      f.w.admin,
      f.property,
      { bounceChargeHeadId: taxed, bounceChargeMinor: 50_000n },
      now.version,
      f.w.meta,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('TAX_REGISTRATION_REQUIRED');
    const untaxed = await head(f);
    expect(
      (
        await settings.update(
          f.w.admin,
          f.property,
          { bounceChargeHeadId: untaxed, bounceChargeMinor: 50_000n },
          now.version,
          f.w.meta,
        )
      ).ok,
    ).toBe(true);
  });
});

describe('OQ-131 / OQ-133 the waiver, the split skip labels and the reads of the other contexts', () => {
  it('OQ-131: a waived charge is recorded as waived and audited; no invoice, no alert, and the other contexts are not read', async () => {
    const f = await fixture({ credit: true });
    await bounceCharge(f);
    await invoice(f);
    const account = await accountOf(f.property, 'unit_id', f.unit);
    const r = value(await record(f, cheque(account)));
    const reads = f.calls.units;
    const b = await bounced(f, r, { waiveCharge: true });
    expect(b.body.cheque!.history.at(-1)).toMatchObject({ bounceChargeOutcome: 'waived', bounceChargeInvoiceId: null });
    expect(f.calls.units).toBe(reads);
    expect(await rows(`SELECT 1 FROM receivables.invoice WHERE property_id = $1`, [f.property])).toHaveLength(1);
    expect((await outboxOf(r.body.id)).map((e) => e.type)).not.toContain('receivables.cheque.bounce-charge-skipped.v1');
    const [audit] = await rows<{ after: Record<string, unknown> }>(
      `SELECT after FROM audit.audit_log WHERE entity_id = $1 AND action = 'receivables.cheque.bounced'`,
      [r.body.id],
    );
    expect(audit!.after).toMatchObject({ bounceCharge: 'waived', waiveCharge: true });
    await expectBooks(f, 'waived');
  });

  it('OQ-133 (architect m3): with no charge configured the bounce reads neither the registry nor residency', async () => {
    const f = await fixture({ credit: true });
    await invoice(f);
    const account = await accountOf(f.property, 'unit_id', f.unit);
    const r = value(await record(f, cheque(account)));
    const reads = { ...f.calls };
    const b = await bounced(f, r);
    expect(b.body.cheque!.history.at(-1)).toMatchObject({ bounceChargeOutcome: 'none' });
    expect(f.calls).toEqual(reads);
  });

  it('OQ-133: a blocked unit is unit_not_billable and an archived member member_archived, each with an alert', async () => {
    const f = await fixture({ credit: true });
    await bounceCharge(f);
    await invoice(f);
    const account = await accountOf(f.property, 'unit_id', f.unit);
    const r = value(await record(f, cheque(account)));
    f.w.parties.unitRows.find((u) => u.id === f.unit)!.status = 'blocked';
    const b = await bounced(f, r);
    expect(b.body.cheque!.history.at(-1)).toMatchObject({ bounceChargeOutcome: 'unit_not_billable' });
    expect((await outboxOf(r.body.id)).find((e) => e.type.endsWith('bounce-charge-skipped.v1'))?.payload).toMatchObject(
      {
        outcome: 'unit_not_billable',
        errorCode: null,
      },
    );

    const member = ids.next();
    f.w.parties.memberRows.push({
      tenantId: f.w.tenant,
      propertyId: f.property,
      id: member,
      name: 'Synthetic Member',
      status: 'active',
    });
    await invoice(f, {}, { memberId: member });
    const memberAccount = await accountOf(f.property, 'member_id', member);
    const m = value(await record(f, cheque(memberAccount, { chequeNumber: '000777' })));
    f.w.parties.memberRows.find((x) => x.id === member)!.status = 'archived';
    const mb = await bounced(f, m);
    expect(mb.body.cheque!.history.at(-1)).toMatchObject({ bounceChargeOutcome: 'member_archived' });
    await expectBooks(f, 'skip labels');
  });
});

describe('OQ-130 the duplicate cheque warning', () => {
  it('OQ-130: the same bank (any case, spaces) and cheque number warns, bounced included, rejected excluded; never refused', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountOf(f.property, 'unit_id', f.unit);
    const first = value(await record(f, cheque(account, { amountMinor: 1_000n })));
    expect(first.body.duplicateCheque).toBeUndefined();
    await bounced(f, first);
    const second = value(
      await record(
        f,
        cheque(account, { amountMinor: 1_000n, bankName: '  synthetic   TEST bank ', chequeNumber: '000123' }),
      ),
    );
    expect(second.status).toBe(201);
    expect(second.body.duplicateCheque).toEqual({ paymentIds: [first.body.id] });
    const other = value(await record(f, cheque(account, { amountMinor: 1_000n, chequeNumber: '000124' })));
    expect(other.body.duplicateCheque).toBeUndefined();
    await expectBooks(f, 'duplicate cheque');
  });
});

describe('ADR-0015 addendum F the March-received, April-cleared year boundary', () => {
  it('ADR-0015 F / OQ-123: received on 31 March keeps its receipt number of that year; cleared on 1 April the money is dated 1 April', async () => {
    const f = await fixture({ start: '2027-03-31T10:00:00' });
    const inv = await invoice(f);
    const account = await accountOf(f.property, 'unit_id', f.unit);
    const r = value(
      await record(
        f,
        cheque(account, { paymentDate: '2027-03-31' as LocalDate, chequeDate: '2027-03-31' as LocalDate }),
      ),
    );
    expect(r.body.receipt!.number).toMatch(/^RCT\/2627\/\d{6}$/);
    const d = value(await status(f, r.body.id, r.body.version, 'deposited', { date: '2027-03-31' }));
    f.w.setTime('2027-04-01T10:00:00');
    const c = value(await status(f, r.body.id, d.body.version, 'cleared', { date: '2027-04-01' }));
    expect(c.body.receipt).toMatchObject({ state: 'issued', number: r.body.receipt!.number });
    expect((await ledgerOf(account)).at(-1)).toMatchObject({
      entry_type: 'allocation_cleared',
      business_date: '2027-04-01',
    });
    expect(await invoiceRow(inv.id)).toMatchObject({ status: 'paid' });
    const succeeded = (await outboxOf(r.body.id)).find((e) => e.type === 'receivables.payment.succeeded.v1')!;
    expect(succeeded.payload).toMatchObject({
      realisation: 'final',
      postedOn: '2027-04-01',
      paymentDate: '2027-03-31',
    });
    await expectBooks(f, 'year boundary');
  });
});

describe('architect m7 / contract-tester gap 4 the stored idempotent answers', () => {
  it('architect m7: record and cheque-status store ids only; a replay rebuilds the same body', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountOf(f.property, 'unit_id', f.unit);
    const k1 = key();
    const r = value(await record(f, cheque(account, { reference: 'CHQ-REF-1' }), k1));
    const d = value(await status(f, r.body.id, r.body.version, 'deposited'));
    const k2 = key();
    // A key is scoped by its actor (ADR-0007): the replay is made by the same staff user.
    const accountant = f.staff('ACCOUNTANT');
    const b = value(await status(f, r.body.id, d.body.version, 'bounced', { key: k2, actor: accountant }));
    const keep = await rows<{ response: unknown }>(
      `SELECT response FROM receivables.idempotency_key WHERE tenant_id = $1 AND (key LIKE $2 OR key LIKE $3)`,
      [f.w.tenant, `%${k1}`, `%${k2}`],
    );
    expect(keep).toHaveLength(2);
    for (const row of keep) {
      expect(Object.keys(row.response as object)).toEqual(['paymentId']);
      expect(JSON.stringify(row.response)).not.toMatch(/Funds insufficient|Synthetic Test Bank|000123|CHQ-REF-1/);
    }
    const again = value(await status(f, r.body.id, d.body.version, 'bounced', { key: k2, actor: accountant }));
    expect(again.replayed).toBe(true);
    expect(again.body).toEqual(b.body);
  });

  it('API-07: an instrument upload with an Idempotency-Key returns the same key on a repeat; another request under it is 422', async () => {
    const f = await fixture();
    const k = key();
    const accountant = f.staff('ACCOUNTANT');
    const first = value(await f.svc.requestInstrumentUpload(accountant, f.property, 'image/jpeg', f.w.meta, idem(k)));
    const again = value(await f.svc.requestInstrumentUpload(accountant, f.property, 'image/jpeg', f.w.meta, idem(k)));
    expect(again.key).toBe(first.key);
    expect(
      await rows(`SELECT 1 FROM receivables.payment_instrument_upload WHERE property_id = $1`, [f.property]),
    ).toHaveLength(1);
    const reused = await f.svc.requestInstrumentUpload(accountant, f.property, 'image/png', f.w.meta, {
      key: k,
      requestHash: 'another',
    });
    expect(reused.ok).toBe(false);
    if (!reused.ok) expect(reused.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('architect m6: a key whose photo was uploaded is accepted; one never uploaded is VALIDATION_FAILED', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountOf(f.property, 'unit_id', f.unit);
    const up = value(await f.svc.requestInstrumentUpload(f.staff('ACCOUNTANT'), f.property, 'image/png', f.w.meta));
    const missing = await record(f, cheque(account, { instrumentUploadKey: up.key }));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(JSON.stringify(missing.error.details)).toContain('instrumentUploadKey');
    stored.set(up.key, { contentType: 'image/png', sizeBytes: 2_048 });
    expect(value(await record(f, cheque(account, { instrumentUploadKey: up.key }))).body.instrumentUploadKey).toBe(
      up.key,
    );
  });
});

describe('architect m4 / m5 the database guards (0059 to 0062) and the reconciliation', () => {
  it('0060: a reversal row must be of the reversed row’s kind and its exact negative (23514)', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const account = await accountOf(f.property, 'unit_id', f.unit);
    const r = value(await record(f, cheque(account, { amountMinor: 118_000n })));
    const [a] = await rows<{ id: string }>(`SELECT id FROM receivables.payment_allocation WHERE payment_id = $1`, [
      r.body.id,
    ]);
    const insert = (amount: number, provisional: boolean) =>
      db.superPool.query(
        `INSERT INTO receivables.payment_allocation (id, tenant_id, property_id, payment_id, account_id, invoice_id,
           amount_minor, provisional, reverses_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [ids.next(), f.w.tenant, f.property, r.body.id, account, inv.id, amount, provisional, a!.id],
      );
    expect((await sqlState(insert(-118_000, false))).code).toBe('23514');
    expect((await sqlState(insert(-100_000, true))).code).toBe('23514');
  });

  it('0061: a cheque past waiting or rejected has its number, date and credit-on-receipt snapshot (23514)', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountOf(f.property, 'unit_id', f.unit);
    const r = value(await record(f, cheque(account)));
    const [p] = await rows<Record<string, unknown>>(`SELECT * FROM receivables.payment WHERE id = $1`, [r.body.id]);
    const insert = (over: { number: string | null; date: string | null; credit: boolean | null }) =>
      sqlState(
        db.superPool.query(
          `INSERT INTO receivables.payment (id, tenant_id, property_id, account_id, collecting_entity_id, channel, mode, state,
             amount_minor, payment_date, bank_name, cheque_number, cheque_date, credit_on_receipt, posted_at)
           VALUES ($1, $2, $3, $4, $5, 'offline', 'cheque', 'received', 100, $6, 'Bank', $7, $8, $9, now())`,
          [
            ids.next(),
            f.w.tenant,
            f.property,
            account,
            p!.collecting_entity_id,
            TODAY,
            over.number,
            over.date,
            over.credit,
          ],
        ),
      );
    for (const over of [
      { number: '000901', date: TODAY, credit: null },
      { number: null, date: TODAY, credit: false },
      { number: '000903', date: null, credit: false },
    ]) {
      const x = await insert(over);
      expect(x.code, JSON.stringify(over)).toBe('23514');
      expect(x.constraint, JSON.stringify(over)).toBe('payment_cheque_complete');
    }
  });

  it('0062: a payment’s instrument key must be one the upload route issued (23503)', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountOf(f.property, 'unit_id', f.unit);
    const r = value(await record(f, cheque(account)));
    const [p] = await rows<Record<string, unknown>>(`SELECT * FROM receivables.payment WHERE id = $1`, [r.body.id]);
    const x = await sqlState(
      db.superPool.query(
        `INSERT INTO receivables.payment (id, tenant_id, property_id, account_id, collecting_entity_id, channel, mode, state,
           amount_minor, payment_date, bank_name, instrument_upload_key, cheque_number, cheque_date)
         VALUES ($1, $2, $3, $4, $5, 'offline', 'cheque', 'pending_confirmation', 100, $6, 'Bank', $7, '000999', $6)`,
        [
          ids.next(),
          f.w.tenant,
          f.property,
          account,
          p!.collecting_entity_id,
          TODAY,
          `receivables/${f.w.tenant}/${f.property}/instruments/${ids.next()}`,
        ],
      ),
    );
    expect(x.code).toBe('23503');
  });

  it('architect m4 (R-01): a receipt whose state does not match its payment, and a live provisional row after clearance, are findings', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountOf(f.property, 'unit_id', f.unit);
    const r = value(await record(f, cheque(account)));
    const d = value(await status(f, r.body.id, r.body.version, 'deposited'));
    value(await status(f, r.body.id, d.body.version, 'cleared'));
    const client = await db.superPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL session_replication_role = replica`);
      await client.query(`UPDATE receivables.receipt SET state = 'provisional' WHERE payment_id = $1`, [r.body.id]);
      const [live] = await client
        .query<{ id: string; invoice_id: string }>(
          `SELECT id, invoice_id FROM receivables.payment_allocation WHERE payment_id = $1 AND provisional AND reverses_id IS NOT NULL`,
          [r.body.id],
        )
        .then((x) => x.rows);
      await client.query(`DELETE FROM receivables.payment_allocation WHERE id = $1`, [live!.id]);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    expect((await findings(f)).map((x) => x.kind).sort()).toEqual([
      'payment_provisional_mismatch',
      'payment_receipt_state_mismatch',
    ]);
  });
});
