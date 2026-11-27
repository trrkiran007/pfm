import {
  PaymentService,
  PaymentSettingsService,
  type InstrumentUploadSigner,
  type RecordOfflinePaymentInput,
} from '@propsquare/application-receivables';
import { UuidV7Generator } from '@propsquare/platform';
import type { Actor, LocalDate } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ReceiptTokenVault } from '../src/receipt-tokens';
import { startDb, type TestDb } from './support/db';
import { makeWorld, RECEIVABLES_KEY, value, type TestWorld } from './support/world';

/**
 * I5 slice 3 fix pass 2 over PostgreSQL as ps_app with RLS (owner ruling OQ-136 of 2026-11-27; PAY-05, OQ-127, OQ-131, RWA-01):
 * (b) an entity edit that removes the tax registration while the property's bounce charge head is taxed is saved with a
 * `bounceChargeNotPostable` warning, and a later bounce records charge_not_postable with its alert, the bounce itself committed;
 * (c) a waiver on a bounce with no charge configured is recorded `none`, as built. Synthetic data only.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const IST_DAY = '2026-11-23T10:00:00';
const TODAY = '2026-11-23' as LocalDate;

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const vault = new ReceiptTokenVault(RECEIVABLES_KEY);
const noFacts = { consumerFacts: async () => ({ memberId: null, activeUnitIds: new Set<string>() }) };
const uploads: InstrumentUploadSigner = {
  presignUpload: async (i) => ({ url: `https://uploads.invalid/${i.key}`, fields: { key: i.key }, expiresAt: 'x' }),
  inspectObject: async () => null,
};
let keySeq = 0;
const key = () => `chqfix2-${ids.next()}-${++keySeq}`;
const idem = (k = key()) => ({ key: k, requestHash: `h-${k}` });

interface Fixture {
  readonly w: TestWorld;
  readonly property: string;
  readonly entity: { readonly id: string; readonly version: number };
  readonly unit: string;
  readonly svc: PaymentService;
  readonly accountant: Actor;
}

async function fixture(): Promise<Fixture> {
  const w = makeWorld(db, IST_DAY);
  const property = w.property();
  const created = value(await w.create(property)).body;
  const unit = ids.next();
  w.parties.unitRows.push({ tenantId: w.tenant, propertyId: property, id: unit, status: 'vacant', code: 'C-201' });
  const settings = new PaymentSettingsService(w.deps);
  const current = value(await settings.get(w.admin, property, w.meta));
  value(await settings.update(w.admin, property, { creditOnReceipt: true }, current.version, w.meta));
  return {
    w,
    property,
    entity: { id: created.id, version: created.version },
    unit,
    svc: new PaymentService(w.deps, vault, noFacts, uploads),
    accountant: w.actor('ACCOUNTANT', property),
  };
}

async function rows<T extends Record<string, unknown>>(text: string, params: unknown[] = []) {
  return (await db.superPool.query(text, params)).rows as T[];
}

async function head(f: Fixture, taxRateBp: number): Promise<string> {
  const id = ids.next();
  await db.superPool.query(
    `INSERT INTO receivables.charge_head (id, tenant_id, property_id, name, tax_rate_bp, hsn_sac, allocation_priority)
     VALUES ($1, $2, $3, $4, $5, $6,
             (SELECT coalesce(max(allocation_priority), 8) + 1 FROM receivables.charge_head WHERE property_id = $3))`,
    [id, f.w.tenant, f.property, `Cheque bounce charge ${id.slice(-6)}`, taxRateBp, taxRateBp > 0 ? '999599' : null],
  );
  return id;
}

/** OQ-103: the bounce charge configured through the settings service (accepted: the entity holds a registration). */
async function bounceCharge(f: Fixture, taxRateBp: number): Promise<string> {
  const id = await head(f, taxRateBp);
  const settings = new PaymentSettingsService(f.w.deps);
  const now = value(await settings.get(f.w.admin, f.property, f.w.meta));
  value(
    await settings.update(
      f.w.admin,
      f.property,
      { bounceChargeHeadId: id, bounceChargeMinor: 50_000n },
      now.version,
      f.w.meta,
    ),
  );
  return id;
}

const accountOf = async (f: Fixture) => {
  const found = await rows<{ id: string }>(
    `SELECT id FROM receivables.billable_account WHERE property_id = $1 AND unit_id = $2`,
    [f.property, f.unit],
  );
  if (found[0]) return found[0].id;
  // No invoice yet: the account is opened by the first one (a zero-tax line, so no registration is needed).
  const k = key();
  value(
    await f.w.svc.invoices.create(
      f.w.admin,
      f.property,
      {
        target: { unitId: f.unit },
        lines: [{ description: 'Maintenance charge', hsnSac: '998713', taxRateBp: 0, amountMinor: 10_000 }],
      },
      { key: k, requestHash: `h-${k}` },
      f.w.meta,
    ),
  );
  return (
    await rows<{ id: string }>(`SELECT id FROM receivables.billable_account WHERE property_id = $1 AND unit_id = $2`, [
      f.property,
      f.unit,
    ])
  )[0]!.id;
};

const cheque = (account: string): RecordOfflinePaymentInput => ({
  accountId: account,
  mode: 'cheque',
  amountMinor: 30_000n,
  paymentDate: TODAY,
  reference: null,
  bankName: 'Synthetic Test Bank',
  allocations: null,
  chequeNumber: '000321',
  chequeDate: TODAY,
});
const status = (
  f: Fixture,
  paymentId: string,
  version: number,
  s: 'deposited' | 'bounced',
  over: { waiveCharge?: boolean } = {},
) =>
  f.svc.chequeStatus(
    f.accountant,
    f.property,
    paymentId,
    {
      version,
      status: s,
      date: TODAY,
      reason: s === 'bounced' ? 'Funds insufficient' : undefined,
      ...(over.waiveCharge !== undefined ? { waiveCharge: over.waiveCharge } : {}),
    },
    idem(),
    f.w.meta,
  );
async function recordAndBounce(f: Fixture, over: { waiveCharge?: boolean } = {}) {
  const account = await accountOf(f);
  const r = value(await f.svc.recordOffline(f.accountant, f.property, cheque(account), idem(), f.w.meta));
  const d = value(await status(f, r.body.id, r.body.version, 'deposited'));
  return { r, b: value(await status(f, r.body.id, d.body.version, 'bounced', over)) };
}
const outboxOf = (aggregate: string) =>
  rows<{ type: string; payload: Record<string, unknown> }>(
    `SELECT type, payload FROM receivables.outbox_event WHERE aggregate_id = $1 ORDER BY id`,
    [aggregate],
  );

describe('OQ-136 (b) removing the tax registration under a taxed bounce charge head', () => {
  it('OQ-136: the edit is saved with a bounceChargeNotPostable warning naming the head; a later bounce records charge_not_postable with an alert', async () => {
    const f = await fixture();
    const taxed = await bounceCharge(f, 1800);
    const edited = await f.w.svc.entities.update(
      f.w.admin,
      f.property,
      f.entity.id,
      { taxRegistration: null },
      f.entity.version,
      f.w.meta,
    );
    expect(edited.ok, JSON.stringify(edited)).toBe(true);
    if (!edited.ok) return;
    expect(edited.value.taxRegistration).toBeNull();
    expect(edited.value.version).toBe(f.entity.version + 1);
    expect(edited.value).toMatchObject({ bounceChargeNotPostable: { chargeHeadId: taxed } });
    const [stored] = await rows<{ tax: string | null }>(
      `SELECT tax_registration AS tax FROM receivables.collecting_entity WHERE id = $1`,
      [f.entity.id],
    );
    expect(stored!.tax).toBeNull();

    const { r, b } = await recordAndBounce(f);
    expect(b.body.state).toBe('bounced');
    expect(b.body.cheque!.history.at(-1)).toMatchObject({
      bounceChargeOutcome: 'charge_not_postable',
      bounceChargeInvoiceId: null,
    });
    const alert = (await outboxOf(r.body.id)).find((e) => e.type === 'receivables.cheque.bounce-charge-skipped.v1');
    expect(alert?.payload).toMatchObject({ outcome: 'charge_not_postable', errorCode: 'TAX_REGISTRATION_REQUIRED' });
  });

  it('OQ-136: no warning when the head is untaxed, when no bounce charge is configured, or when the registration stays', async () => {
    const untaxed = await fixture();
    await bounceCharge(untaxed, 0);
    const a = value(
      await untaxed.w.svc.entities.update(
        untaxed.w.admin,
        untaxed.property,
        untaxed.entity.id,
        { taxRegistration: null },
        untaxed.entity.version,
        untaxed.w.meta,
      ),
    );
    expect(a).not.toHaveProperty('bounceChargeNotPostable');

    const none = await fixture();
    const n = value(
      await none.w.svc.entities.update(
        none.w.admin,
        none.property,
        none.entity.id,
        { taxRegistration: null },
        none.entity.version,
        none.w.meta,
      ),
    );
    expect(n).not.toHaveProperty('bounceChargeNotPostable');

    const kept = await fixture();
    await bounceCharge(kept, 1800);
    const k = value(
      await kept.w.svc.entities.update(
        kept.w.admin,
        kept.property,
        kept.entity.id,
        { legalName: 'Synthetic Maintenance Trust Renamed' },
        kept.entity.version,
        kept.w.meta,
      ),
    );
    expect(k).not.toHaveProperty('bounceChargeNotPostable');
  });
});

describe('OQ-136 (c) a waiver with no bounce charge configured', () => {
  it('OQ-136: waiveCharge on a bounce with no charge configured is recorded none, as built (no invoice, no alert)', async () => {
    const f = await fixture();
    await accountOf(f);
    const before = await rows(`SELECT id FROM receivables.invoice WHERE property_id = $1`, [f.property]);
    const { r, b } = await recordAndBounce(f, { waiveCharge: true });
    expect(b.body.state).toBe('bounced');
    expect(b.body.cheque!.history.at(-1)).toMatchObject({ bounceChargeOutcome: 'none', bounceChargeInvoiceId: null });
    const after = await rows(`SELECT id FROM receivables.invoice WHERE property_id = $1`, [f.property]);
    expect(after).toEqual(before);
    expect((await outboxOf(r.body.id)).map((e) => e.type)).not.toContain('receivables.cheque.bounce-charge-skipped.v1');
  });
});
