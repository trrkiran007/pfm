import {
  ConvenienceFeeService,
  DailyCollectionsService,
  GatewayCredentialService,
  OnlinePaymentService,
  PaymentService,
  PaymentSettingsService,
  ReceiptDocumentService,
  ReceiptReprintService,
  ReceivablesNotifier,
  SETTLEMENT_ALERT_CONSUMER,
  SETTLEMENT_UNMATCHED,
  SETTLEMENT_UNMATCHED_ALERT,
  SettlementImportService,
  SettlementLagService,
  SettlementUnmatchedAlerter,
  type GatewayMonitor,
  type ReceivablesDeps,
  type RecordOfflinePaymentInput,
  type SettlementFiles,
  RENDER_LEASE_MS,
} from '@propsquare/application-receivables';
import { InvoiceReconciliation } from '@propsquare/application-receivables/system-entry';
import type { NotificationRequest } from '@propsquare/application-kernel';
import type { ReceiptDocument } from '@propsquare/domain-receivables';
import { UuidV7Generator } from '@propsquare/platform';
import type { Actor, LocalDate } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeReceivablesObjectStore } from '../src/fake-object-store';
import { FakePaymentGateway } from '../src/fake-payment-gateway';
import { PgReceiptTokenRenderReader, ReceiptTokenVault } from '../src/receipt-tokens';
import { RazorpaySettlementReportParser } from '../src/settlement-report';
import { startDb, type TestDb } from './support/db';
import { makeWorld, RECEIVABLES_KEY, value, type TestWorld } from './support/world';

/**
 * I5 slice 9 fix pass over PostgreSQL as ps_app with RLS (owner rulings R3 to R8, coordinator defaults C1 to C9, the
 * contract-tester's gaps B1 to B7; migrations 0084 to 0088). PAY-11: the settlement lag and the awaiting window at its boundary
 * in the property time zone, the line types, re-imports with other parameters and used upload keys, another entity an audited
 * 404, the alert through the outbox, six concurrent identical imports, and the matching edges. PAY-09: the fee fields of the
 * order answer and the daily summary, the checkout restriction and the capture by another method, a partial payment with a fee,
 * the flag off between order and capture, and a second capture or another amount to advance with the review flag. RCT-07: the
 * auditor, the optional Idempotency-Key, the per-receipt re-send cap, the claimed copy render (one in flight, one object, the
 * printed version), a copy racing a cancellation, a provisional cheque copy with both marks, and the worker after the flag is
 * off. Isolation tests are named @isolation, the concurrency test @concurrency. Synthetic data only.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const IST_DAY = '2026-11-27T10:00:00';
const TODAY = '2026-11-27' as LocalDate;
const LINE = { description: 'Maintenance charge', hsnSac: '998713', taxRateBp: 1800, amountMinor: 100_000 };
const KEY_SECRET = 'SYNTH-KEY-SECRET-0019';
const WEBHOOK_SECRET = 'SYNTH-WEBHOOK-SECRET-0019';
const PDF = new Uint8Array(Buffer.from('%PDF-1.4\n% receipt\n%%EOF\n', 'latin1'));

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const vault = new ReceiptTokenVault(RECEIVABLES_KEY);
const noFacts = { consumerFacts: async () => ({ memberId: null, activeUnitIds: new Set<string>() }) };
let keySeq = 0;
const idem = () => {
  const k = `s9f-${ids.next()}-${++keySeq}`;
  return { key: k, requestHash: `h-${k}` };
};
const offFlags = (...off: string[]): Partial<ReceivablesDeps> => ({
  flags: { isEnabled: async (_t: string, flag: string) => !off.includes(flag) },
});

async function rows<T extends Record<string, unknown>>(text: string, params: unknown[] = []) {
  return (await db.superPool.query(text, params)).rows as T[];
}
const sqlState = async (p: Promise<unknown>): Promise<{ code?: string }> => {
  try {
    await p;
    return {};
  } catch (e) {
    return e as { code?: string };
  }
};
const denials = async (tenantId: string, entityId: string) =>
  (
    await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM audit.audit_log WHERE tenant_id = $1 AND action = 'access.denied' AND entity_id = $2`,
      [tenantId, entityId],
    )
  )[0]!.n;

interface Fixture {
  readonly w: TestWorld;
  readonly property: string;
  readonly entityId: string;
  readonly unit: string;
  readonly member: string;
  readonly gateway: FakePaymentGateway;
  readonly online: OnlinePaymentService;
  readonly offline: PaymentService;
  readonly alerts: { name: string; attrs: Record<string, unknown> }[];
  readonly accountant: Actor;
}

async function fixture(w: TestWorld = makeWorld(db, IST_DAY)): Promise<Fixture> {
  const property = w.property();
  const created = value(await w.create(property)).body;
  const unit = ids.next();
  const member = ids.next();
  w.parties.unitRows.push({ tenantId: w.tenant, propertyId: property, id: unit, status: 'occupied', code: 'S9F-101' });
  w.parties.memberRows.push({
    tenantId: w.tenant,
    propertyId: property,
    id: member,
    name: 'Synthetic Payer',
    status: 'active',
  });
  w.parties.occupants.push({ tenantId: w.tenant, propertyId: property, unitId: unit, memberId: member });
  value(
    await new GatewayCredentialService(w.deps).put(
      w.admin,
      property,
      created.id,
      { keyId: 'rzp_test_SYNTH0019', keySecret: KEY_SECRET, webhookSecret: WEBHOOK_SECRET, idempotency: idem() },
      w.meta,
    ),
  );
  const gateway = new FakePaymentGateway(w.deps.gatewaySecrets);
  const alerts: Fixture['alerts'] = [];
  const sink: GatewayMonitor = { count: () => undefined, alert: (name, attrs) => void alerts.push({ name, attrs }) };
  return {
    w,
    property,
    entityId: created.id,
    unit,
    member,
    gateway,
    online: new OnlinePaymentService(w.deps, vault, noFacts, gateway, sink),
    offline: new PaymentService(w.deps, vault, noFacts),
    alerts,
    accountant: w.actor('ACCOUNTANT', property),
  };
}

async function invoice(f: Fixture) {
  return value(
    await f.w.svc.invoices.create(
      f.w.admin,
      f.property,
      { target: { unitId: f.unit }, lines: [{ ...LINE }] },
      idem(),
      f.w.meta,
    ),
  ).body;
}
const accountOf = async (f: Fixture) =>
  (
    await rows<{ id: string }>(`SELECT id FROM receivables.billable_account WHERE property_id = $1 AND unit_id = $2`, [
      f.property,
      f.unit,
    ])
  )[0]!.id;
const credentialOf = async (f: Fixture) =>
  (await rows<{ id: string }>(`SELECT id FROM receivables.gateway_credential WHERE property_id = $1`, [f.property]))[0]!
    .id;

async function setCardFee(f: Fixture, rule = { bearer: 'payer', fixedMinor: 0, percentBp: 200 }) {
  const fees = new ConvenienceFeeService(f.w.deps);
  const current = value(await fees.get(f.w.admin, f.property, f.w.meta));
  return value(await fees.update(f.w.admin, f.property, { card: rule }, current.version, f.w.meta));
}

/** Hosted checkout through the fake (by `method` when given), then the signed payment.captured webhook. */
async function capture(
  f: Fixture,
  online: OnlinePaymentService,
  orderId: string,
  opts: { amountMinor?: bigint; method?: string } = {},
) {
  const paid = await f.gateway.checkout(orderId, opts);
  const d = f.gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET);
  value(
    await online.handleWebhook(
      {
        tenantId: f.w.tenant,
        credentialId: await credentialOf(f),
        rawBody: d.rawBody,
        signature: d.signature,
        eventId: d.eventId,
      },
      f.w.meta,
    ),
  );
  return paid.payment;
}

async function order(
  f: Fixture,
  invoiceId: string,
  method: 'card' | 'upi' | null = 'card',
  amountMinor: bigint | null = null,
) {
  return value(
    await f.online.createOrder(
      f.accountant,
      f.property,
      { invoiceIds: [invoiceId], amountMinor, ...(method ? { method } : {}) },
      idem(),
      f.w.meta,
    ),
  ).body;
}

async function expectBooks(f: Fixture, label: string) {
  const accounts = await rows<{ id: string; balance: string; advance: string }>(
    `SELECT id, balance_minor::text AS balance, advance_balance_minor::text AS advance FROM receivables.billable_account
      WHERE property_id = $1`,
    [f.property],
  );
  for (const a of accounts) {
    const [l] = await rows<{ b: string; a: string }>(
      `SELECT COALESCE(sum(balance_delta), 0)::text AS b, COALESCE(sum(advance_delta), 0)::text AS a
         FROM receivables.ledger_entry WHERE account_id = $1`,
      [a.id],
    );
    expect(l!.b, `${label}: balance`).toBe(a.balance);
    expect(l!.a, `${label}: advance`).toBe(a.advance);
  }
  await new InvoiceReconciliation({
    uow: f.w.deps.uow,
    ids,
    clock: f.w.deps.clock,
    properties: f.w.deps.properties,
    alerts: { alert: () => undefined },
  }).checkProperty(f.w.tenant, f.property, ids.next());
  expect(
    await rows(`SELECT kind FROM receivables.reconciliation_finding WHERE property_id = $1`, [f.property]),
    `${label}: reconciliation`,
  ).toEqual([]);
}

const outboxOf = (aggregate: string, type: string) =>
  rows<{ id: string; payload: Record<string, unknown> }>(
    `SELECT id, payload FROM receivables.outbox_event WHERE aggregate_id = $1 AND type = $2 ORDER BY occurred_at, id`,
    [aggregate, type],
  );
const outboxOfProperty = (propertyId: string, type: string) =>
  rows<{ id: string; aggregate_id: string; payload: Record<string, unknown> }>(
    `SELECT id, aggregate_id, payload FROM receivables.outbox_event WHERE property_id = $1 AND type = $2 ORDER BY occurred_at, id`,
    [propertyId, type],
  );

// ---------------------------------------------------------------------------------------------------------------------------
// PAY-11

function settlementFiles(store: Map<string, Uint8Array>): SettlementFiles {
  return {
    presignUpload: async (i: { key: string }) => ({
      url: `https://uploads.invalid/${i.key}`,
      fields: {},
      expiresAt: 'x',
    }),
    read: async (key: string, maxBytes: number) => {
      const b = store.get(key) ?? null;
      return b && b.length <= maxBytes ? b : null;
    },
  };
}
const csv = (lines: string[]) =>
  new TextEncoder().encode(['entity_id,type,amount,fee,tax,currency', ...lines].join('\n'));

async function settle(f: Fixture, over: Partial<ReceivablesDeps> = {}) {
  const store = new Map<string, Uint8Array>();
  const svc = new SettlementImportService(
    { ...f.w.deps, ...over },
    settlementFiles(store),
    new RazorpaySettlementReportParser(),
  );
  const lag = new SettlementLagService(f.w.deps);
  const upload = async (bytes: Uint8Array) => {
    const u = value(
      await new SettlementImportService(
        f.w.deps,
        settlementFiles(store),
        new RazorpaySettlementReportParser(),
      ).requestUpload(f.accountant, f.property, f.w.meta),
    );
    store.set(u.key, bytes);
    return u.key;
  };
  const input = (
    uploadKey: string,
    over2: Partial<{ collectingEntityId: string; periodFrom: string; periodTo: string }> = {},
  ) => ({
    uploadKey,
    collectingEntityId: f.entityId,
    periodFrom: TODAY,
    periodTo: TODAY,
    ...over2,
  });
  const setLag = async (days: number) => {
    const current = value(await lag.get(f.w.admin, f.property, f.w.meta));
    return value(await lag.update(f.w.admin, f.property, days, current.version, f.w.meta));
  };
  return { svc, lag, upload, input, setLag, store };
}

/** n invoices paid online by the fake (no fee), captured at the world's current time. */
async function paidOnline(f: Fixture, n: number) {
  const out: { paymentId: string; gatewayPaymentId: string }[] = [];
  for (let i = 0; i < n; i++) {
    const o = await order(f, (await invoice(f)).id, null);
    const paid = await capture(f, f.online, o.checkout.orderId);
    out.push({ paymentId: o.paymentId, gatewayPaymentId: paid.paymentId });
  }
  return out;
}

describe('PAY-11 R6 the settlement lag over PostgreSQL (migrations 0084, 0086)', () => {
  it('R6 / OQ-110: the lag is stored on the billing row at the version it shares with the payment settings (409 on a stale one); 5 by default (R9)', async () => {
    const f = await fixture();
    const { lag } = await settle(f);
    const first = value(await lag.get(f.w.admin, f.property, f.w.meta));
    expect(first.settlementLagDays).toBe(5);
    const changed = value(await lag.update(f.w.admin, f.property, 2, first.version, f.w.meta));
    expect(changed).toEqual({ settlementLagDays: 2, version: first.version + 1 });
    const settings = new PaymentSettingsService(f.w.deps);
    const ps = value(await settings.get(f.w.admin, f.property, f.w.meta));
    expect(ps.version).toBe(changed.version);
    const stale = await lag.update(f.w.admin, f.property, 1, first.version, f.w.meta);
    expect(!stale.ok && stale.error.code).toBe('VERSION_CONFLICT');
    const [row] = await rows<{ settlement_lag_days: number }>(
      `SELECT settlement_lag_days FROM receivables.property_billing WHERE property_id = $1`,
      [f.property],
    );
    expect(row!.settlement_lag_days).toBe(2);
    expect(
      (
        await sqlState(
          db.superPool.query(
            `UPDATE receivables.property_billing SET settlement_lag_days = 31 WHERE property_id = $1`,
            [f.property],
          ),
        )
      ).code,
    ).toBe('23514');
    const [audit] = await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM audit.audit_log WHERE tenant_id = $1 AND action = 'receivables.settlement_lag.updated'`,
      [f.w.tenant],
    );
    expect(audit!.n).toBe('1');
  });

  it('R6: at the lag boundary in the property time zone: captured 23:30 IST on (to - lag) is missing and alerted; captured 00:30 IST the next day is awaiting_settlement, neither flagged nor alerted', async () => {
    const w = makeWorld(db, '2026-11-20T10:00:00');
    const f = await fixture(w);
    const { svc, upload, input, setLag } = await settle(f);
    // Fix pass 2 (R9): the default became 5 days; this boundary is drawn with a lag of 3, set explicitly.
    await setLag(3);
    // 2026-11-24 23:30 IST is 18:00 UTC on the 24th; 2026-11-25 00:30 IST is 19:00 UTC on the 24th (same UTC day).
    w.setTime('2026-11-24T23:30:00');
    const [late] = await paidOnline(f, 1);
    w.setTime('2026-11-25T00:30:00');
    const [early] = await paidOnline(f, 1);
    w.setTime('2026-11-27T10:00:00');
    const r = value(await svc.importReport(f.accountant, f.property, input(await upload(csv([]))), f.w.meta));
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ settlementLagDays: 3, periodFrom: TODAY, periodTo: TODAY, flagged: 1 });
    expect(r.body.counts).toMatchObject({ missing: 1, awaiting_settlement: 1 });
    const lines = value(
      await svc.lines(f.accountant, f.property, r.body.id, { limit: 10, cursor: null, outcome: null }, f.w.meta),
    );
    expect(lines.items.map((l) => [l.paymentId, l.outcome, l.lineNo])).toEqual([
      [late!.paymentId, 'missing', null],
      [early!.paymentId, 'awaiting_settlement', null],
    ]);
    const events = await outboxOf(r.body.id, SETTLEMENT_UNMATCHED);
    expect(events.map((e) => e.payload)).toEqual([
      {
        importId: r.body.id,
        collectingEntityId: f.entityId,
        flagged: 1,
        counts: { amountMismatch: 0, unknown: 0, missing: 1, duplicateLine: 0, nonPaymentEntry: 0 },
      },
    ]);
    // The awaiting payment, named by the next report, matches as usual.
    const next = value(
      await svc.importReport(
        f.accountant,
        f.property,
        input(await upload(csv([`${early!.gatewayPaymentId},payment,118000,0,0,INR`])), {
          periodFrom: '2026-11-28',
          periodTo: '2026-11-28',
        }),
        f.w.meta,
      ),
    );
    expect(next.body.counts.matched).toBe(1);
  });

  it('R6: with no capture past the lag an import of an earlier settlement day only has missing payments; an all-awaiting import writes no alert event', async () => {
    const f = await fixture();
    const { svc, upload, input } = await settle(f);
    await paidOnline(f, 2);
    const r = value(await svc.importReport(f.accountant, f.property, input(await upload(csv([]))), f.w.meta));
    expect(r.body.counts).toMatchObject({ missing: 0, awaiting_settlement: 2 });
    expect(r.body.flagged).toBe(0);
    expect(await outboxOf(r.body.id, SETTLEMENT_UNMATCHED)).toEqual([]);
  });
});

describe('PAY-11 R9 the default settlement lag is 5 days (migration 0089)', () => {
  it('R9: a new property reads lag 5, both before its billing row exists and from the column default once it does; range unchanged', async () => {
    const f = await fixture();
    const { lag } = await settle(f);
    expect(value(await lag.get(f.w.admin, f.property, f.w.meta)).settlementLagDays).toBe(5);
    // A payment-settings write creates the billing row with the column defaults.
    const settings = new PaymentSettingsService(f.w.deps);
    const cur = value(await settings.get(f.w.admin, f.property, f.w.meta));
    value(await settings.update(f.w.admin, f.property, { partialPaymentsEnabled: true }, cur.version, f.w.meta));
    const [row] = await rows<{ settlement_lag_days: number }>(
      `SELECT settlement_lag_days FROM receivables.property_billing WHERE property_id = $1`,
      [f.property],
    );
    expect(row!.settlement_lag_days).toBe(5);
    expect(value(await lag.get(f.w.admin, f.property, f.w.meta)).settlementLagDays).toBe(5);
    const [col] = await rows<{ column_default: string }>(
      `SELECT column_default FROM information_schema.columns
        WHERE table_schema = 'receivables' AND table_name = 'property_billing' AND column_name = 'settlement_lag_days'`,
    );
    expect(col!.column_default).toBe('5');
  });
});

describe('PAY-11 R7 line types over PostgreSQL (migration 0084)', () => {
  it('R7: refund, adjustment, dispute and chargeback lines are non_payment_entry, stored and alerted; settlement and transfer totals pass; only payment lines match', async () => {
    const f = await fixture();
    const { svc, upload, input, setLag } = await settle(f);
    await setLag(0);
    const [a] = await paidOnline(f, 1);
    const file = csv([
      `${a!.gatewayPaymentId},payment,118000,2000,360,INR`,
      'rfnd_SYNTH000001,refund,-5000,0,0,INR',
      'adj_SYNTH0000001,adjustment,100,0,0,INR',
      'disp_SYNTH000001,dispute,-200,0,0,INR',
      'chb_SYNTH0000001,chargeback,-300,0,0,INR',
      'setl_SYNTH000001,settlement,117640,0,0,INR',
      'trf_SYNTH0000001,transfer,100,0,0,INR',
    ]);
    const r = value(await svc.importReport(f.accountant, f.property, input(await upload(file)), f.w.meta));
    expect(r.body.counts).toEqual({
      matched: 1,
      amount_mismatch: 0,
      unknown: 0,
      missing: 0,
      duplicate_line: 0,
      ignored: 2,
      awaiting_settlement: 0,
      non_payment_entry: 4,
    });
    expect(r.body.flagged).toBe(4);
    const lines = value(
      await svc.lines(
        f.accountant,
        f.property,
        r.body.id,
        { limit: 10, cursor: null, outcome: 'non_payment_entry' },
        f.w.meta,
      ),
    );
    expect(lines.items.map((l) => [l.entryType, l.paymentId, l.reportedMinor])).toEqual([
      ['refund', null, -5000],
      ['adjustment', null, 100],
      ['dispute', null, -200],
      ['chargeback', null, -300],
    ]);
    expect((await outboxOf(r.body.id, SETTLEMENT_UNMATCHED)).map((e) => e.payload.counts)).toEqual([
      { amountMismatch: 0, unknown: 0, missing: 0, duplicateLine: 0, nonPaymentEntry: 4 },
    ]);
    // Migration 0084: a non-payment entry names no payment of ours.
    expect(
      (
        await sqlState(
          db.superPool.query(
            `INSERT INTO receivables.settlement_line (id, tenant_id, property_id, import_id, position, line_no, outcome, payment_id, expected_minor)
             VALUES ($1, $2, $3, $4, 99, 99, 'non_payment_entry', $5, 1)`,
            [ids.next(), f.w.tenant, f.property, r.body.id, a!.paymentId],
          ),
        )
      ).code,
    ).toBe('23514');
  });
});

describe('PAY-11 C2 C3 C5 re-imports and entities over PostgreSQL (migration 0085)', () => {
  it('C2: the same bytes with the same entity and period answer the first import (200); with another period or another entity, 409 INVALID_STATE naming the first', async () => {
    const f = await fixture();
    const { svc, upload, input } = await settle(f);
    const file = csv(['pay_SYNTHC2000001,payment,100,0,0,INR']);
    const first = value(await svc.importReport(f.accountant, f.property, input(await upload(file)), f.w.meta));
    const same = value(await svc.importReport(f.accountant, f.property, input(await upload(file)), f.w.meta));
    expect(same).toEqual({ status: 200, body: first.body });
    const otherPeriod = await svc.importReport(
      f.accountant,
      f.property,
      input(await upload(file), { periodFrom: '2026-11-20', periodTo: '2026-11-26' }),
      f.w.meta,
    );
    expect(!otherPeriod.ok && otherPeriod.error.code).toBe('INVALID_STATE');
    expect(!otherPeriod.ok && otherPeriod.error.details).toEqual([
      { reason: 'file_imported_with_other_parameters', importId: first.body.id },
    ]);
    // A second collecting entity of the property (a change, OQ-67), before any balance exists.
    const entity2 = value(await f.w.create(f.property, { replacesEntityId: f.entityId, replacesVersion: 1 })).body;
    const otherEntity = await svc.importReport(
      f.accountant,
      f.property,
      input(await upload(file), { collectingEntityId: entity2.id }),
      f.w.meta,
    );
    expect(!otherEntity.ok && otherEntity.error.code).toBe('INVALID_STATE');
    expect(await rows(`SELECT id FROM receivables.settlement_import WHERE property_id = $1`, [f.property])).toEqual([
      { id: first.body.id },
    ]);
  });

  it('C3: an upload key serves one import: other bytes under a used key are 409 upload_key_used; the database refuses a second import of a key', async () => {
    const f = await fixture();
    const { svc, upload, input, store } = await settle(f);
    const key = await upload(csv([]));
    const first = value(await svc.importReport(f.accountant, f.property, input(key), f.w.meta));
    store.set(key, csv(['pay_SYNTHC3000001,payment,100,0,0,INR']));
    const reused = await svc.importReport(f.accountant, f.property, input(key), f.w.meta);
    expect(!reused.ok && reused.error.code).toBe('INVALID_STATE');
    expect(!reused.ok && reused.error.details).toEqual([{ reason: 'upload_key_used', importId: first.body.id }]);
    const [row] = await rows<Record<string, unknown>>(`SELECT * FROM receivables.settlement_import WHERE id = $1`, [
      first.body.id,
    ]);
    expect(
      (
        await sqlState(
          db.superPool.query(
            `INSERT INTO receivables.settlement_import (id, tenant_id, property_id, collecting_entity_id, upload_key, file_sha256,
               period_from, period_to, line_count, counts, flagged, imported_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $7, 0, '{}', 0, $8)`,
            [
              ids.next(),
              f.w.tenant,
              f.property,
              f.entityId,
              row!.upload_key,
              'b'.repeat(64),
              TODAY,
              f.accountant.userId,
            ],
          ),
        )
      ).code,
    ).toBe('23505');
  });

  it('C5 @isolation: another property’s or another tenant’s collecting entity is an audited 404 with one denial row each; nothing imported', async () => {
    const f = await fixture();
    const { svc, upload, input } = await settle(f);
    const sameTenant = f.w.property();
    const otherEntity = value(await f.w.create(sameTenant)).body;
    const other = await fixture();
    for (const entityId of [otherEntity.id, other.entityId]) {
      const r = await svc.importReport(
        f.accountant,
        f.property,
        input(await upload(csv([])), { collectingEntityId: entityId }),
        f.w.meta,
      );
      expect(!r.ok && r.error.code).toBe('NOT_FOUND');
      expect(await denials(f.w.tenant, entityId)).toBe('1');
    }
    expect(await rows(`SELECT 1 FROM receivables.settlement_import WHERE property_id = $1`, [f.property])).toEqual([]);
  });
});

describe('PAY-11 C6 the unmatched alert through the outbox', () => {
  it('C6 / NFR-13: a flagged import writes one receivables.settlement.unmatched.v1 event; its consumer alerts once per event over the PostgreSQL inbox', async () => {
    const f = await fixture();
    const { svc, upload, input } = await settle(f);
    const r = value(
      await svc.importReport(
        f.accountant,
        f.property,
        input(await upload(csv(['pay_SYNTHC6000001,payment,100,0,0,INR']))),
        f.w.meta,
      ),
    );
    const [event] = await outboxOf(r.body.id, SETTLEMENT_UNMATCHED);
    expect(event).toBeDefined();
    const alerts: { name: string; attrs: Record<string, unknown> }[] = [];
    const alerter = new SettlementUnmatchedAlerter({
      uow: f.w.deps.uow,
      alerts: { alert: (name, attrs) => void alerts.push({ name, attrs: { ...attrs } }) },
    });
    const delivery = {
      eventId: event!.id,
      tenantId: f.w.tenant,
      propertyId: f.property,
      payload: event!.payload as never,
    };
    expect(await alerter.handle(delivery)).toBe('alerted');
    expect(await alerter.handle(delivery)).toBe('duplicate');
    expect(alerts).toEqual([
      {
        name: SETTLEMENT_UNMATCHED_ALERT,
        attrs: {
          tenantId: f.w.tenant,
          propertyId: f.property,
          importId: r.body.id,
          collectingEntityId: f.entityId,
          flagged: 1,
          amountMismatch: 0,
          unknown: 1,
          missing: 0,
          duplicateLine: 0,
          nonPaymentEntry: 0,
        },
      },
    ]);
    const [inbox] = await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.inbox_event WHERE consumer = $1 AND event_id = $2`,
      [SETTLEMENT_ALERT_CONSUMER, event!.id],
    );
    expect(inbox!.n).toBe('1');
    expect(JSON.stringify(event!.payload)).not.toMatch(/pay_SYNTH|uploads|receivables\//);
  });

  it('B1 @concurrency: 6 concurrent imports of the same bytes give one import, one 201 and five 200, one alert event, no error', async () => {
    const f = await fixture();
    const { svc, upload, input } = await settle(f);
    const file = csv(['pay_SYNTHB1000001,payment,100,0,0,INR']);
    const keys = await Promise.all(Array.from({ length: 6 }, () => upload(file)));
    const results = await Promise.all(keys.map((k) => svc.importReport(f.accountant, f.property, input(k), f.w.meta)));
    const statuses = results.map((r) => (r.ok ? r.value.status : r.error.code));
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s === 200)).toHaveLength(5);
    const firstId = results.flatMap((r) => (r.ok ? [r.value.body.id] : []));
    expect(new Set(firstId).size).toBe(1);
    expect(
      await rows(`SELECT id FROM receivables.settlement_import WHERE property_id = $1`, [f.property]),
    ).toHaveLength(1);
    expect(await outboxOfProperty(f.property, SETTLEMENT_UNMATCHED)).toHaveLength(1);
  });
});

describe('PAY-11 B4 matching edges over PostgreSQL', () => {
  it('B4: a second line of a payment is duplicate_line; a fee-bearing capture matches on the amount plus the fee and the amount alone is amount_mismatch', async () => {
    const f = await fixture();
    const { svc, upload, input, setLag } = await settle(f);
    await setLag(0);
    await setCardFee(f);
    const o = await order(f, (await invoice(f)).id, 'card');
    const g = (await capture(f, f.online, o.checkout.orderId)).paymentId;
    const gross = value(
      await svc.importReport(
        f.accountant,
        f.property,
        input(await upload(csv([`${g},payment,120360,2400,432,INR`, `${g},payment,120360,2400,432,INR`]))),
        f.w.meta,
      ),
    );
    expect(gross.body.counts).toMatchObject({ matched: 1, duplicate_line: 1, amount_mismatch: 0 });
    const net = value(
      await svc.importReport(
        f.accountant,
        f.property,
        input(await upload(csv([`${g},payment,118000,2400,432,INR`]))),
        f.w.meta,
      ),
    );
    expect(net.body.counts).toMatchObject({ matched: 0, amount_mismatch: 1 });
    const lines = value(
      await svc.lines(f.accountant, f.property, net.body.id, { limit: 5, cursor: null, outcome: null }, f.w.meta),
    );
    expect(lines.items[0]).toMatchObject({
      outcome: 'amount_mismatch',
      reportedMinor: 118_000,
      expectedMinor: 120_360,
    });
  });

  it('B4 @isolation: another tenant’s gateway payment id is unknown in this tenant, never linked', async () => {
    const a = await fixture();
    const [theirs] = await paidOnline(a, 1);
    const b = await fixture();
    const { svc, upload, input } = await settle(b);
    const r = value(
      await svc.importReport(
        b.accountant,
        b.property,
        input(await upload(csv([`${theirs!.gatewayPaymentId},payment,118000,0,0,INR`]))),
        b.w.meta,
      ),
    );
    const lines = value(
      await svc.lines(b.accountant, b.property, r.body.id, { limit: 5, cursor: null, outcome: null }, b.w.meta),
    );
    expect(lines.items.map((l) => [l.outcome, l.paymentId])).toEqual([['unknown', null]]);
  });

  it('B4: a reversed online payment still matches (the money was captured); another entity’s payment is not ours for this entity; a capture before the window is neither missing nor awaiting', async () => {
    const w = makeWorld(db, '2026-11-10T10:00:00');
    const f = await fixture(w);
    const { svc, upload, input, setLag } = await settle(f);
    await setLag(0);
    const [old] = await paidOnline(f, 1);
    w.setTime(IST_DAY);
    const [reversed, kept] = await paidOnline(f, 2);
    const payments = new PaymentService(f.w.deps, vault, noFacts);
    const asked = value(
      await payments.requestReversal(
        f.accountant,
        f.property,
        reversed!.paymentId,
        { reason: 'Entered twice' },
        idem(),
        f.w.meta,
      ),
    );
    const pending = asked.body.reversalRequests.find((q) => q.state === 'pending')!;
    value(
      await payments.approveReversal(
        f.w.actor('PROPERTY_MANAGER', f.property),
        f.property,
        reversed!.paymentId,
        pending.id,
        { version: pending.version },
        idem(),
        f.w.meta,
      ),
    );
    const [state] = await rows<{ state: string }>(`SELECT state FROM receivables.payment WHERE id = $1`, [
      reversed!.paymentId,
    ]);
    expect(state!.state).toBe('reversed');
    const r = value(
      await svc.importReport(
        f.accountant,
        f.property,
        input(await upload(csv([`${reversed!.gatewayPaymentId},payment,118000,0,0,INR`]))),
        f.w.meta,
      ),
    );
    const lines = value(
      await svc.lines(f.accountant, f.property, r.body.id, { limit: 10, cursor: null, outcome: null }, f.w.meta),
    );
    expect(lines.items.map((l) => [l.paymentId, l.outcome])).toEqual([
      [reversed!.paymentId, 'matched'],
      [kept!.paymentId, 'missing'],
    ]);
    expect(lines.items.some((l) => l.paymentId === old!.paymentId)).toBe(false);
  });
});

describe('PAY-11 B4 another collecting entity', () => {
  it('B4: a capture through one entity’s merchant account is unknown in an import for another entity of the property, and not missing there', async () => {
    const f = await fixture();
    const { svc, upload, input, setLag } = await settle(f);
    await setLag(0);
    // Paid in full under the first entity, then a change to a second entity (OQ-67: no open balance remains).
    const [ours] = await paidOnline(f, 1);
    const entity2 = value(await f.w.create(f.property, { replacesEntityId: f.entityId, replacesVersion: 1 })).body;
    const r = value(
      await svc.importReport(
        f.accountant,
        f.property,
        input(await upload(csv([`${ours!.gatewayPaymentId},payment,118000,0,0,INR`])), {
          collectingEntityId: entity2.id,
        }),
        f.w.meta,
      ),
    );
    expect(r.body.counts).toMatchObject({ unknown: 1, matched: 0, missing: 0 });
    // Other bytes (the same bytes for another entity are a 409, C2).
    const mine = value(
      await svc.importReport(
        f.accountant,
        f.property,
        input(await upload(csv([`${ours!.gatewayPaymentId},payment,118000,1,0,INR`]))),
        f.w.meta,
      ),
    );
    expect(mine.body.counts.matched).toBe(1);
  });
});

describe('PAY-11 B7 the flag off at infrastructure', () => {
  it('B7 / Q-12: with pay.settlement_import off the upload, the import, the lists and the lag answer FEATURE_DISABLED and nothing is written', async () => {
    const f = await fixture();
    const { upload } = await settle(f);
    const key = await upload(csv([]));
    const off = offFlags('pay.settlement_import');
    const svc = new SettlementImportService(
      { ...f.w.deps, ...off },
      settlementFiles(new Map()),
      new RazorpaySettlementReportParser(),
    );
    const lag = new SettlementLagService({ ...f.w.deps, ...off });
    const results = [
      await svc.requestUpload(f.accountant, f.property, f.w.meta),
      await svc.importReport(
        f.accountant,
        f.property,
        { uploadKey: key, collectingEntityId: f.entityId, periodFrom: TODAY, periodTo: TODAY },
        f.w.meta,
      ),
      await svc.list(f.accountant, f.property, { limit: 5, cursor: null }, f.w.meta),
      await svc.get(f.accountant, f.property, ids.next(), f.w.meta),
      await svc.lines(f.accountant, f.property, ids.next(), { limit: 5, cursor: null, outcome: null }, f.w.meta),
      await lag.get(f.w.admin, f.property, f.w.meta),
      await lag.update(f.w.admin, f.property, 1, 1, f.w.meta),
    ];
    for (const r of results) expect(!r.ok && r.error.code).toBe('FEATURE_DISABLED');
    expect(await rows(`SELECT 1 FROM receivables.settlement_import WHERE property_id = $1`, [f.property])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// PAY-09

describe('PAY-09 R4 C1 the fee fields and the method over PostgreSQL (migration 0088)', () => {
  it('R4 / C1: an order answer with a payer-borne fee carries the fee line, the order amount and the checkout restriction to its method; without a fee it has none of them', async () => {
    const f = await fixture();
    await setCardFee(f);
    const withFee = await order(f, (await invoice(f)).id, 'card');
    expect(withFee).toMatchObject({
      amountMinor: 118_000,
      convenienceFee: { method: 'card', amountMinor: 2_360 },
      orderAmountMinor: 120_360,
      checkoutRestriction: { method: 'card' },
    });
    const absorbed = await order(f, (await invoice(f)).id, 'upi');
    for (const k of ['convenienceFee', 'orderAmountMinor', 'checkoutRestriction']) expect(k in absorbed, k).toBe(false);
    // The fake hosted checkout honours the restriction: the payer pays by the order's method.
    const paid = await capture(f, f.online, withFee.checkout.orderId);
    expect(paid.method).toBe('card');
    const detail = value(await f.offline.get(f.accountant, f.property, withFee.paymentId, f.w.meta));
    expect(detail.gateway?.captureReview).toBeNull();
    expect(f.alerts.filter((a) => a.attrs.outcome === 'method_mismatch')).toEqual([]);
  });

  it('C1: a capture by another method than the fee’s posts as usual (the fee unchanged), shows captureReview method_mismatch and is alerted; the captured method is fixed once set', async () => {
    const f = await fixture();
    await setCardFee(f);
    const inv = await invoice(f);
    const o = await order(f, inv.id, 'card');
    await capture(f, f.online, o.checkout.orderId, { method: 'upi' });
    const [p] = await rows<{ state: string; fee: string; method: string; captured: string; review: string | null }>(
      `SELECT state, convenience_fee_minor::text AS fee, convenience_fee_method AS method, captured_method AS captured,
              capture_review AS review FROM receivables.payment WHERE id = $1`,
      [o.paymentId],
    );
    expect(p).toEqual({ state: 'success', fee: '2360', method: 'card', captured: 'upi', review: null });
    const [i] = await rows<{ status: string }>(`SELECT status FROM receivables.invoice WHERE id = $1`, [inv.id]);
    expect(i!.status).toBe('paid');
    const detail = value(await f.offline.get(f.accountant, f.property, o.paymentId, f.w.meta));
    expect(detail.gateway?.captureReview).toBe('method_mismatch');
    expect(f.alerts.filter((a) => a.attrs.outcome === 'method_mismatch').map((a) => a.attrs.paymentId)).toEqual([
      o.paymentId,
    ]);
    expect(
      (
        await sqlState(
          db.superPool.query(`UPDATE receivables.payment SET captured_method = 'card' WHERE id = $1`, [o.paymentId]),
        )
      ).code,
    ).toBe('23514');
    await expectBooks(f, 'method mismatch');
  });

  it('R4: the daily summary carries the day’s fee line while the flag is on (unrestricted readers), and none with the flag off', async () => {
    const f = await fixture();
    await setCardFee(f);
    const o = await order(f, (await invoice(f)).id, 'card');
    await capture(f, f.online, o.checkout.orderId);
    const daily = (deps: ReceivablesDeps) =>
      new DailyCollectionsService(deps, { collectorNames: async () => new Map() }, { alert: () => undefined });
    const on = value(await daily(f.w.deps).summary(f.accountant, f.property, { date: TODAY }, f.w.meta));
    expect(on.convenienceFees).toEqual({ count: 1, amountMinor: 2_360 });
    expect(on.totals.collected).toEqual({ count: 1, amountMinor: 118_000 });
    const off = value(
      await daily({ ...f.w.deps, ...offFlags('pay.convenience_fee') }).summary(
        f.accountant,
        f.property,
        { date: TODAY },
        f.w.meta,
      ),
    );
    expect('convenienceFees' in off).toBe(false);
  });
});

describe('PAY-09 B5 R8 fee edges over PostgreSQL', () => {
  it('B5: a partial amount by card: the fee is on the partial amount (half-up), the invoice is partially paid by the amount only', async () => {
    const f = await fixture();
    const settings = new PaymentSettingsService(f.w.deps);
    const cur = value(await settings.get(f.w.admin, f.property, f.w.meta));
    value(await settings.update(f.w.admin, f.property, { partialPaymentsEnabled: true }, cur.version, f.w.meta));
    await setCardFee(f);
    const inv = await invoice(f);
    const o = await order(f, inv.id, 'card', 50_001n);
    expect(f.gateway.orders.get(o.checkout.orderId)?.amountMinor).toBe(51_001n);
    await capture(f, f.online, o.checkout.orderId);
    const [p] = await rows<{ amount: string; fee: string }>(
      `SELECT amount_minor::text AS amount, convenience_fee_minor::text AS fee FROM receivables.payment WHERE id = $1`,
      [o.paymentId],
    );
    expect(p).toEqual({ amount: '50001', fee: '1000' });
    const [i] = await rows<{ status: string; paid: string }>(
      `SELECT status, amount_paid_minor::text AS paid FROM receivables.invoice WHERE id = $1`,
      [inv.id],
    );
    expect(i).toEqual({ status: 'partially_paid', paid: '50001' });
    await expectBooks(f, 'partial fee');
  });

  it('B5 / Q-12: the flag switched off between the order and the capture: the capture of the order amount posts normally (no review, one payment)', async () => {
    const f = await fixture();
    await setCardFee(f);
    const o = await order(f, (await invoice(f)).id, 'card');
    const off = new OnlinePaymentService(
      { ...f.w.deps, ...offFlags('pay.convenience_fee') },
      vault,
      noFacts,
      f.gateway,
      {
        count: () => undefined,
        alert: () => undefined,
      },
    );
    await capture(f, off, o.checkout.orderId);
    const ps = await rows<{ state: string; review: string | null }>(
      `SELECT state, capture_review AS review FROM receivables.payment WHERE property_id = $1`,
      [f.property],
    );
    expect(ps).toEqual([{ state: 'success', review: null }]);
    await expectBooks(f, 'flag off between');
  });

  it('R8: a second capture of a fee-bearing order becomes advance whole (the fee included) with the second_capture review flag', async () => {
    const f = await fixture();
    await setCardFee(f);
    const o = await order(f, (await invoice(f)).id, 'card');
    await capture(f, f.online, o.checkout.orderId);
    await capture(f, f.online, o.checkout.orderId);
    const ps = await rows<{ amount: string; fee: string; review: string | null }>(
      `SELECT amount_minor::text AS amount, convenience_fee_minor::text AS fee, capture_review AS review
         FROM receivables.payment WHERE property_id = $1 ORDER BY created_at, id`,
      [f.property],
    );
    expect(ps).toEqual([
      { amount: '118000', fee: '2360', review: null },
      { amount: '120360', fee: '0', review: 'second_capture' },
    ]);
    const [acct] = await rows<{ advance: string }>(
      `SELECT advance_balance_minor::text AS advance FROM receivables.billable_account WHERE id = $1`,
      [await accountOf(f)],
    );
    expect(acct!.advance).toBe('120360');
    expect(f.alerts.some((a) => a.attrs.outcome === 'second_capture')).toBe(true);
    await expectBooks(f, 'second capture with fee');
  });

  it('R8: a capture of another amount than the order (amount plus fee) becomes advance whole with the amount_mismatch review flag; the order stays open', async () => {
    const f = await fixture();
    await setCardFee(f);
    const inv = await invoice(f);
    const o = await order(f, inv.id, 'card');
    await capture(f, f.online, o.checkout.orderId, { amountMinor: 118_000n });
    const ps = await rows<{ id: string; state: string; amount: string; fee: string; review: string | null }>(
      `SELECT id, state, amount_minor::text AS amount, convenience_fee_minor::text AS fee, capture_review AS review
         FROM receivables.payment WHERE property_id = $1 ORDER BY created_at, id`,
      [f.property],
    );
    expect(ps.map(({ id: _id, ...rest }) => rest)).toEqual([
      { state: 'initiated', amount: '118000', fee: '2360', review: null },
      { state: 'success', amount: '118000', fee: '0', review: 'amount_mismatch' },
    ]);
    const [acct] = await rows<{ advance: string }>(
      `SELECT advance_balance_minor::text AS advance FROM receivables.billable_account WHERE id = $1`,
      [await accountOf(f)],
    );
    expect(acct!.advance).toBe('118000');
    const [i] = await rows<{ status: string }>(`SELECT status FROM receivables.invoice WHERE id = $1`, [inv.id]);
    expect(i!.status).toBe('posted');
    expect(f.alerts.some((a) => a.attrs.outcome === 'amount_mismatch')).toBe(true);
    await expectBooks(f, 'amount mismatch with fee');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// RCT-07

async function copySetup(over: Partial<ReceivablesDeps> = {}, mode: 'cash' | 'cheque' = 'cash') {
  const f = await fixture(makeWorld(db, IST_DAY, over));
  const objects = new FakeReceivablesObjectStore(f.w.deps.clock);
  const rendered: ReceiptDocument[] = [];
  const gate: { hold?: Promise<void> } = {};
  const renderer = (deps: ReceivablesDeps = f.w.deps) =>
    new ReceiptDocumentService({
      uow: deps.uow,
      objects,
      renderer: {
        renderReceipt: async (document) => {
          if (gate.hold && document.duplicateMark) await gate.hold;
          rendered.push(document);
          return new Uint8Array([...PDF, rendered.length]);
        },
      },
      clock: deps.clock,
      ids,
      tokens: new PgReceiptTokenRenderReader(db.appPool, vault),
      sources: {
        property: async () => ({ name: 'Green Meadows', timezone: 'Asia/Kolkata', addressLines: ['1 Synthetic Road'] }),
        units: (t, p, u) => f.w.parties.units(t, p, u),
        members: (t, p, m) => f.w.parties.members(t, p, m),
        primaryOccupants: (t, p, u) => f.w.parties.primaryOccupants(t, p, u),
        collectorNames: async (_t, users) => new Map(users.map((u) => [u, 'Synthetic Collector'])),
      },
      webBaseUrl: 'https://app.example.test',
    });
  await invoice(f);
  const input: RecordOfflinePaymentInput =
    mode === 'cash'
      ? {
          accountId: await accountOf(f),
          mode: 'cash',
          amountMinor: 118_000n,
          paymentDate: TODAY,
          reference: null,
          bankName: null,
          allocations: null,
        }
      : ({
          accountId: await accountOf(f),
          mode: 'cheque',
          amountMinor: 118_000n,
          paymentDate: TODAY,
          reference: null,
          bankName: 'Synthetic Test Bank',
          allocations: null,
          chequeNumber: '000919',
          chequeDate: TODAY,
        } as RecordOfflinePaymentInput);
  const paid = value(await f.offline.recordOffline(f.accountant, f.property, input, idem(), f.w.meta)).body;
  const receiptId = paid.receipt!.id;
  const reprints = new ReceiptReprintService(f.w.deps, objects);
  const sent: NotificationRequest[] = [];
  const notifier = new ReceivablesNotifier({
    uow: f.w.deps.uow,
    notifications: { send: async (n: NotificationRequest) => (sent.push(n), { outcome: 'sent' }) as never },
    channels: { enabled: async () => ['email'] },
  });
  const renderOriginal = () =>
    renderer().renderIssued({ tenantId: f.w.tenant, propertyId: f.property, receiptId, eventId: ids.next() });
  const renderCopy = (reprintId: string, eventId = ids.next(), deps?: ReceivablesDeps) =>
    renderer(deps).renderReprint({ tenantId: f.w.tenant, propertyId: f.property, reprintId, eventId });
  return {
    f,
    objects,
    rendered,
    receiptId,
    reprints,
    notifier,
    sent,
    renderOriginal,
    renderCopy,
    gate,
    paymentId: paid.id,
  };
}

describe('RCT-07 R3 C7 the request over PostgreSQL', () => {
  it('R3: the auditor reads the copies and their links but cannot ask one; front desk can', async () => {
    const s = await copySetup();
    await s.renderOriginal();
    const auditor = s.f.w.actor('AUDITOR', s.f.property);
    for (const kind of ['print', 'resend'] as const) {
      const r = await s.reprints.request(auditor, s.f.property, s.receiptId, kind, s.f.w.meta);
      expect(!r.ok && r.error.code).toBe('FORBIDDEN');
    }
    const copy = value(
      await s.reprints.request(s.f.w.actor('FRONT_DESK', s.f.property), s.f.property, s.receiptId, 'print', s.f.w.meta),
    );
    await s.renderCopy(copy.id);
    expect(value(await s.reprints.list(auditor, s.f.property, s.receiptId, s.f.w.meta)).items.map((i) => i.id)).toEqual(
      [copy.id],
    );
    expect(value(await s.reprints.pdf(auditor, s.f.property, s.receiptId, copy.id, s.f.w.meta)).url).toContain(
      '/receipts/',
    );
  });

  it('C7 / ADR-0007: with an Idempotency-Key a repeated request answers the first copy (one row, one audit, one event); without one each request is a copy', async () => {
    const s = await copySetup();
    await s.renderOriginal();
    const k = idem();
    const one = value(await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'print', s.f.w.meta, k));
    const two = value(await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'print', s.f.w.meta, k));
    expect(two).toEqual(one);
    const reused = await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'resend', s.f.w.meta, {
      key: k.key,
      requestHash: 'other',
    });
    expect(!reused.ok && reused.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    value(await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'print', s.f.w.meta));
    expect(await rows(`SELECT id FROM receivables.receipt_reprint WHERE receipt_id = $1`, [s.receiptId])).toHaveLength(
      2,
    );
    expect(await outboxOf(s.receiptId, 'receivables.receipt.reprint-requested.v1')).toHaveLength(2);
  });

  it('C7: a receipt is re-sent at most 5 times an hour across users (the shared limiter keyed by the receipt)', async () => {
    const counts = new Map<string, number>();
    const limiter = {
      hit: async (key: string, limit: number) => {
        const n = (counts.get(key) ?? 0) + 1;
        counts.set(key, n);
        return { allowed: n <= limit };
      },
    };
    const s = await copySetup({ numberLookups: limiter });
    await s.renderOriginal();
    const results = [];
    for (let i = 0; i < 6; i++)
      results.push(
        await s.reprints.request(
          s.f.w.actor('ACCOUNTANT', s.f.property),
          s.f.property,
          s.receiptId,
          'resend',
          s.f.w.meta,
        ),
      );
    expect(results.map((r) => (r.ok ? 'ok' : r.error.code))).toEqual(['ok', 'ok', 'ok', 'ok', 'ok', 'RATE_LIMITED']);
    expect(value(await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'print', s.f.w.meta)).kind).toBe(
      'print',
    );
  });
});

describe('RCT-07 R5 C8 C9 B6 the copy render over PostgreSQL (migration 0087)', () => {
  it('C8: the copy records the receipt version it printed; its key is fixed by the copy id', async () => {
    const s = await copySetup();
    await s.renderOriginal();
    const copy = value(await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'print', s.f.w.meta));
    expect(copy.renderedReceiptVersion).toBeNull();
    expect(await s.renderCopy(copy.id)).toBe('rendered');
    const [row] = await rows<{ pdf_key: string; rendered_receipt_version: number }>(
      `SELECT pdf_key, rendered_receipt_version FROM receivables.receipt_reprint WHERE id = $1`,
      [copy.id],
    );
    expect(row!.pdf_key).toBe(`receivables/${s.f.w.tenant}/${s.f.property}/receipts/${s.receiptId}/${copy.id}.pdf`);
    expect(row!.rendered_receipt_version).toBe(1);
    expect(
      value(await s.reprints.list(s.f.accountant, s.f.property, s.receiptId, s.f.w.meta)).items[0]!
        .renderedReceiptVersion,
    ).toBe(1);
    expect(
      (
        await sqlState(
          db.superPool.query(`UPDATE receivables.receipt_reprint SET rendered_receipt_version = 2 WHERE id = $1`, [
            copy.id,
          ]),
        )
      ).code,
    ).toBe('23514');
  });

  it('B6 / C8: the same render event delivered three times at once: one render recorded, one object, one rendered event; the others wait (in_progress) and then find it done', async () => {
    const s = await copySetup();
    await s.renderOriginal();
    const copy = value(await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'print', s.f.w.meta));
    const before = s.objects.objects.size;
    const eventId = ids.next();
    const out = await Promise.all([
      s.renderCopy(copy.id, eventId),
      s.renderCopy(copy.id, eventId),
      s.renderCopy(copy.id),
    ]);
    expect(out.filter((o) => o === 'rendered')).toHaveLength(1);
    expect(out.every((o) => ['rendered', 'in_progress', 'duplicate', 'current'].includes(o))).toBe(true);
    // OQ-347: when the other event won the claim, both deliveries of this event answered in_progress and recorded nothing;
    // its retry then finds the copy recorded (current). Otherwise one of them recorded the event (duplicate).
    expect(await s.renderCopy(copy.id, eventId)).toBe(
      out[0] !== 'in_progress' || out[1] !== 'in_progress' ? 'duplicate' : 'current',
    );
    expect(await s.renderCopy(copy.id, eventId)).toBe('duplicate');
    expect(await s.renderCopy(copy.id)).toBe('current');
    expect(s.objects.objects.size - before).toBe(1);
    expect(await outboxOf(s.receiptId, 'receivables.receipt.reprint-rendered.v1')).toHaveLength(1);
  });

  it('OQ-347 / RCT-07 / B6: when another event takes the copy-render claim first, both deliveries of the event wait (in_progress); its retry finds the copy recorded (current) and a further delivery is a duplicate', async () => {
    const s = await copySetup();
    await s.renderOriginal();
    const copy = value(await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'print', s.f.w.meta));
    const before = s.objects.objects.size;
    const eventId = ids.next();
    let release!: () => void;
    s.gate.hold = new Promise<void>((r) => (release = r));
    // The delivery of another event takes the claim first and is held in the renderer.
    const other = s.renderCopy(copy.id);
    for (let i = 0; i < 100; i++) {
      const [c] = await rows<{ n: string }>(
        `SELECT count(*)::text AS n FROM receivables.render_claim WHERE property_id = $1 AND consumer = 'receivables.receipt-copy-renderer'`,
        [s.f.property],
      );
      if (c!.n === '1') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const same = await Promise.all([s.renderCopy(copy.id, eventId), s.renderCopy(copy.id, eventId)]);
    release();
    expect([...same, await other]).toEqual(['in_progress', 'in_progress', 'rendered']);
    // The event was never processed: its retry finds the copy recorded and records the event.
    expect(await s.renderCopy(copy.id, eventId)).toBe('current');
    expect(await s.renderCopy(copy.id, eventId)).toBe('duplicate');
    const recorded = await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.receipt_reprint WHERE id = $1 AND pdf_key IS NOT NULL`,
      [copy.id],
    );
    expect(recorded[0]!.n).toBe('1');
    expect(s.objects.objects.size - before).toBe(1);
    expect(await outboxOf(s.receiptId, 'receivables.receipt.reprint-rendered.v1')).toHaveLength(1);
  });

  it('R5 / C8: at most one copy of a property is in flight: a second copy waits (in_progress) while the first holds the claim; a first render is never held back', async () => {
    const s = await copySetup();
    await s.renderOriginal();
    const a = value(await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'print', s.f.w.meta));
    const b = value(await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'print', s.f.w.meta));
    let release!: () => void;
    s.gate.hold = new Promise<void>((r) => (release = r));
    const first = s.renderCopy(a.id);
    // Wait until the first copy holds the claim.
    for (let i = 0; i < 100; i++) {
      const [c] = await rows<{ n: string }>(
        `SELECT count(*)::text AS n FROM receivables.render_claim WHERE property_id = $1 AND consumer = 'receivables.receipt-copy-renderer'`,
        [s.f.property],
      );
      if (c!.n === '1') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(await s.renderCopy(b.id)).toBe('in_progress');
    // A first render of another receipt of the property is not held back by the copy in flight.
    const other = value(
      await s.f.offline.recordOffline(
        s.f.accountant,
        s.f.property,
        {
          accountId: await accountOf(s.f),
          mode: 'cash',
          amountMinor: 1_000n,
          paymentDate: TODAY,
          reference: null,
          bankName: null,
          allocations: null,
        },
        idem(),
        s.f.w.meta,
      ),
    ).body;
    const plain = new ReceiptDocumentService({
      uow: s.f.w.deps.uow,
      objects: s.objects,
      renderer: { renderReceipt: async () => PDF },
      clock: s.f.w.deps.clock,
      ids,
      tokens: new PgReceiptTokenRenderReader(db.appPool, vault),
      sources: {
        property: async () => ({ name: 'Green Meadows', timezone: 'Asia/Kolkata', addressLines: ['1 Synthetic Road'] }),
        units: (t, p, u) => s.f.w.parties.units(t, p, u),
        members: (t, p, m) => s.f.w.parties.members(t, p, m),
        primaryOccupants: (t, p, u) => s.f.w.parties.primaryOccupants(t, p, u),
        collectorNames: async (_t, users) => new Map(users.map((u) => [u, 'Synthetic Collector'])),
      },
      webBaseUrl: 'https://app.example.test',
    });
    expect(
      await plain.renderIssued({
        tenantId: s.f.w.tenant,
        propertyId: s.f.property,
        receiptId: other.receipt!.id,
        eventId: ids.next(),
      }),
    ).toBe('rendered');
    release();
    expect(await first).toBe('rendered');
    expect(await s.renderCopy(b.id)).toBe('rendered');
  });

  it('B6 / C8: a copy requested, then the receipt cancelled before the worker renders: the copy prints Cancelled and Duplicate with the same number; a re-send of it still goes out', async () => {
    const s = await copySetup();
    await s.renderOriginal();
    const print = value(await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'print', s.f.w.meta));
    const resend = value(await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'resend', s.f.w.meta));
    const payments = new PaymentService(s.f.w.deps, vault, noFacts);
    const asked = value(
      await payments.requestReversal(
        s.f.accountant,
        s.f.property,
        s.paymentId,
        { reason: 'Entered twice' },
        idem(),
        s.f.w.meta,
      ),
    );
    const q = asked.body.reversalRequests.find((r) => r.state === 'pending')!;
    value(
      await payments.approveReversal(
        s.f.w.actor('PROPERTY_MANAGER', s.f.property),
        s.f.property,
        s.paymentId,
        q.id,
        { version: q.version },
        idem(),
        s.f.w.meta,
      ),
    );
    expect(await s.renderCopy(print.id)).toBe('rendered');
    expect(await s.renderCopy(resend.id)).toBe('rendered');
    const original = s.rendered[0]!;
    const copy = s.rendered[s.rendered.length - 1]!;
    expect(copy.duplicateMark).toBe('Duplicate');
    expect(copy.watermark).toBe('Cancelled');
    expect(copy.number).toBe(original.number);
    const [v] = await rows<{ request: number; printed: number }>(
      `SELECT receipt_version AS request, rendered_receipt_version AS printed FROM receivables.receipt_reprint WHERE id = $1`,
      [print.id],
    );
    expect(v).toEqual({ request: 1, printed: 2 });
    // C8: a cancelled receipt may still be re-sent (the copy prints Cancelled and Duplicate).
    const again = value(await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'resend', s.f.w.meta));
    expect(again.kind).toBe('resend');
    for (const e of await outboxOf(s.receiptId, 'receivables.receipt.reprint-rendered.v1')) {
      const payload = e.payload as { reprintId: string; receiptId: string; kind: 'print' | 'resend' };
      await s.notifier.handleReprintRendered({
        eventId: e.id,
        tenantId: s.f.w.tenant,
        propertyId: s.f.property,
        payload,
      });
    }
    expect(s.sent.map((n) => n.data)).toEqual([{ receiptId: s.receiptId, reprintId: resend.id }]);
  });

  it('B6: a provisional cheque receipt’s copy prints both marks: Subject to Realisation and Duplicate', async () => {
    const s = await copySetup({}, 'cheque');
    await s.renderOriginal();
    expect(s.rendered[0]!.watermark).toBe('Subject to Realisation');
    const copy = value(await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'print', s.f.w.meta));
    expect(await s.renderCopy(copy.id)).toBe('rendered');
    const doc = s.rendered[s.rendered.length - 1]!;
    expect([doc.watermark, doc.duplicateMark]).toEqual(['Subject to Realisation', 'Duplicate']);
  });

  it('B6 / C9: copies already queued when rct.duplicate_reprint is turned off are drained by the worker (rendered and delivered); no new copy can be asked', async () => {
    const s = await copySetup();
    await s.renderOriginal();
    const resend = value(await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'resend', s.f.w.meta));
    const offDeps = { ...s.f.w.deps, ...offFlags('rct.duplicate_reprint') };
    expect(await s.renderCopy(resend.id, ids.next(), offDeps)).toBe('rendered');
    const [e] = await outboxOf(s.receiptId, 'receivables.receipt.reprint-rendered.v1');
    const notifier = new ReceivablesNotifier({
      uow: offDeps.uow,
      notifications: { send: async (n: NotificationRequest) => (s.sent.push(n), { outcome: 'sent' }) as never },
      channels: { enabled: async () => ['email'] },
    });
    expect(
      await notifier.handleReprintRendered({
        eventId: e!.id,
        tenantId: s.f.w.tenant,
        propertyId: s.f.property,
        payload: e!.payload as { reprintId: string; receiptId: string; kind: 'print' | 'resend' },
      }),
    ).toBe('sent');
    const refused = await new ReceiptReprintService(offDeps, s.objects).request(
      s.f.accountant,
      s.f.property,
      s.receiptId,
      'print',
      s.f.w.meta,
    );
    expect(!refused.ok && refused.error.code).toBe('FEATURE_DISABLED');
  });

  it('@isolation NFR-08: another property of the tenant gets an audited 404 on a copy request, the list and the link (one denial row each)', async () => {
    const s = await copySetup();
    await s.renderOriginal();
    const copy = value(await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'print', s.f.w.meta));
    const second = s.f.w.property();
    value(await s.f.w.create(second));
    const elsewhere = s.f.w.actor('ACCOUNTANT', second);
    const r1 = await s.reprints.request(elsewhere, second, s.receiptId, 'print', s.f.w.meta);
    const r2 = await s.reprints.list(elsewhere, second, s.receiptId, s.f.w.meta);
    expect([!r1.ok && r1.error.code, !r2.ok && r2.error.code]).toEqual(['NOT_FOUND', 'NOT_FOUND']);
    expect(await denials(s.f.w.tenant, s.receiptId)).toBe('2');
    const r3 = await s.reprints.pdf(elsewhere, second, s.receiptId, copy.id, s.f.w.meta);
    expect(!r3.ok && r3.error.code).toBe('NOT_FOUND');
    expect(await denials(s.f.w.tenant, copy.id)).toBe('1');
  });
});

/**
 * I5 slice 9 fix pass 2 (coordinator defaults C6, C7, C8; CLAUDE.md section 8; ADR-0004, ADR-0007). A replay is never limited and a
 * refused or unknown request never counts against a receipt's re-send cap; the alert consumer raises one alert under concurrent
 * delivery; a stale copy render never overwrites the PDF of a copy already recorded.
 */
describe('RCT-07 C7 fix 2 the limits count only a copy that will be written (over PostgreSQL)', () => {
  const counting = () => {
    const counts = new Map<string, number>();
    return {
      counts,
      limiter: {
        hit: async (key: string, limit: number) => {
          const n = (counts.get(key) ?? 0) + 1;
          counts.set(key, n);
          return { allowed: n <= limit };
        },
      },
    };
  };
  const resendKey = (s: { f: Fixture; receiptId: string }) => `receipt-resend:${s.f.w.tenant}:${s.receiptId}`;

  it('RCT-07 / C7: a keyed re-send repeated 6 times answers the first copy 6 times: one row, one audit, counted once', async () => {
    const c = counting();
    const s = await copySetup({ numberLookups: c.limiter });
    await s.renderOriginal();
    const k = idem();
    const answers = [];
    for (let i = 0; i < 6; i++)
      answers.push(value(await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'resend', s.f.w.meta, k)));
    for (const a of answers) expect(a).toEqual(answers[0]);
    expect(await rows(`SELECT id FROM receivables.receipt_reprint WHERE receipt_id = $1`, [s.receiptId])).toHaveLength(
      1,
    );
    expect(c.counts.get(resendKey(s))).toBe(1);
  });

  it('RCT-07 / C7: after the cap is reached a replay of the first keyed re-send returns the first answer', async () => {
    const c = counting();
    const s = await copySetup({ numberLookups: c.limiter });
    await s.renderOriginal();
    const k = idem();
    const first = value(await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'resend', s.f.w.meta, k));
    for (let i = 0; i < 4; i++)
      value(
        await s.reprints.request(
          s.f.w.actor('ACCOUNTANT', s.f.property),
          s.f.property,
          s.receiptId,
          'resend',
          s.f.w.meta,
        ),
      );
    const over = await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'resend', s.f.w.meta);
    expect(!over.ok && over.error.code).toBe('RATE_LIMITED');
    expect(value(await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'resend', s.f.w.meta, k))).toEqual(
      first,
    );
  });

  it('RCT-07 / RCT-01: re-sends refused 409 before the first render do not count; after the render 5 re-sends go out', async () => {
    const c = counting();
    const s = await copySetup({ numberLookups: c.limiter });
    for (let i = 0; i < 6; i++) {
      const r = await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'resend', s.f.w.meta);
      expect(!r.ok && r.error.code).toBe('INVALID_STATE');
    }
    expect(c.counts.get(resendKey(s))).toBeUndefined();
    await s.renderOriginal();
    const after = [];
    for (let i = 0; i < 5; i++)
      after.push((await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'resend', s.f.w.meta)).ok);
    expect(after).toEqual([true, true, true, true, true]);
  });

  it('RCT-07 C7 @isolation NFR-08: staff of another property asking 6 re-sends of this receipt get 404 each with a denial row and use none of its cap; this property’s accountant still re-sends', async () => {
    const c = counting();
    const s = await copySetup({ numberLookups: c.limiter });
    await s.renderOriginal();
    const second = s.f.w.property();
    value(await s.f.w.create(second));
    const elsewhere = s.f.w.actor('PROPERTY_MANAGER', second);
    for (let i = 0; i < 6; i++) {
      const r = await s.reprints.request(elsewhere, second, s.receiptId, 'resend', s.f.w.meta);
      expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    }
    expect(await denials(s.f.w.tenant, s.receiptId)).toBe('6');
    expect(c.counts.get(resendKey(s))).toBeUndefined();
    expect(value(await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'resend', s.f.w.meta)).kind).toBe(
      'resend',
    );
  });
});

describe('PAY-11 C6 fix 2 the unmatched alert once under concurrent delivery', () => {
  it('C6 @concurrency: three concurrent deliveries of one alert event give exactly one alert and one inbox row', async () => {
    const f = await fixture();
    const { svc, upload, input } = await settle(f);
    const r = value(
      await svc.importReport(
        f.accountant,
        f.property,
        input(await upload(csv(['pay_SYNTHC6F20001,payment,100,0,0,INR']))),
        f.w.meta,
      ),
    );
    const [event] = await outboxOf(r.body.id, SETTLEMENT_UNMATCHED);
    const alerts: string[] = [];
    // Each delivery's seen check waits until all three are in it (or 300 ms pass), so without a lock all three see no inbox row.
    let inSeen = 0;
    let allIn!: () => void;
    const together = new Promise<void>((r) => (allIn = r));
    const uow = {
      ...f.w.deps.uow,
      run: <T>(scope: never, fn: (tx: never) => Promise<T>) =>
        f.w.deps.uow.run(scope, (tx) =>
          fn({
            ...(tx as object),
            inbox: {
              ...(tx as { inbox: object }).inbox,
              seen: async (consumer: string, eventId: string) => {
                if (++inSeen === 3) allIn();
                await Promise.race([together, new Promise((r) => setTimeout(r, 300))]);
                return (tx as { inbox: { seen: (c: string, e: string) => Promise<boolean> } }).inbox.seen(
                  consumer,
                  eventId,
                );
              },
            },
          } as never),
        ),
    } as typeof f.w.deps.uow;
    const alerter = new SettlementUnmatchedAlerter({
      uow,
      alerts: { alert: (name) => void alerts.push(name) },
    });
    const delivery = {
      eventId: event!.id,
      tenantId: f.w.tenant,
      propertyId: f.property,
      payload: event!.payload as never,
    };
    const out = await Promise.all([alerter.handle(delivery), alerter.handle(delivery), alerter.handle(delivery)]);
    expect(out.sort()).toEqual(['alerted', 'duplicate', 'duplicate']);
    expect(alerts).toEqual([SETTLEMENT_UNMATCHED_ALERT]);
    const [inbox] = await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.inbox_event WHERE consumer = $1 AND event_id = $2`,
      [SETTLEMENT_ALERT_CONSUMER, event!.id],
    );
    expect(inbox!.n).toBe('1');
  });
});

describe('RCT-07 C8 fix 2 a stale copy render never overwrites a recorded copy', () => {
  it('C8: a render whose lease lapsed while a second render of the same copy took over and recorded first stores nothing; the object stays the recorded one', async () => {
    const s = await copySetup();
    await s.renderOriginal();
    const copy = value(await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'print', s.f.w.meta));
    // The first render waits at the renderer (a thenable records that it arrived) while holding the claim.
    let release!: () => void;
    let arrived = false;
    s.gate.hold = {
      then: (resolve: () => void) => {
        arrived = true;
        release = resolve;
      },
    } as unknown as Promise<void>;
    const stale = s.renderCopy(copy.id);
    for (let i = 0; i < 300 && !arrived; i++) await new Promise((r) => setTimeout(r, 10));
    expect(arrived).toBe(true);
    // The second render runs after the first one's lease has lapsed (a later clock) and is not held at the gate.
    s.gate.hold = undefined;
    const later = { now: () => new Date(s.f.w.deps.clock.now().getTime() + RENDER_LEASE_MS + 1_000) };
    expect(await s.renderCopy(copy.id, ids.next(), { ...s.f.w.deps, clock: later })).toBe('rendered');
    const [row] = await rows<{ pdf_key: string }>(`SELECT pdf_key FROM receivables.receipt_reprint WHERE id = $1`, [
      copy.id,
    ]);
    const recorded = Array.from(s.objects.objects.get(row!.pdf_key)!.body);
    release();
    expect(['in_progress', 'current']).toContain(await stale);
    expect(Array.from(s.objects.objects.get(row!.pdf_key)!.body)).toEqual(recorded);
    expect(await outboxOf(s.receiptId, 'receivables.receipt.reprint-rendered.v1')).toHaveLength(1);
  });
});
