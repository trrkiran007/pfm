import type { FakePaymentGateway, FakeReceivablesObjectStore } from '@propsquare/infrastructure-receivables';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedDemo, type DemoSeed } from '../scripts/seed-core';
import { receiptWorker, type ReceiptWorker } from './support/e2e-receipts';
import { DEVICE, startHarness, type Harness } from './support/harness';
import { LINE, newKey, postInvoice, sql, unitBody } from './support/receivables-s2';
import {
  WIDTHS,
  pickPorts,
  startJourney,
  type BrowserPage,
  type Credentials,
  type Journey,
} from './support/browser-journey';
import { acceptInviteRaw } from './support/world';

/**
 * I5 slice 9 in the browser (PAY-09, PAY-10, PAY-11, RCT-07, Q-12, OQ-08, OQ-99, OQ-161, API-04, NFR-15; BRD section 12): each P1
 * screen with its flag on and off, at 360 and 1280 px, axe on every page visited (a serious or critical violation fails) and
 * keyboard reach. The E2E-02 harness: a throwaway PostgreSQL, the migrations and the demo seed, the API with the fake gateway's
 * local checkout step and the production web build in Chromium. Flags are switched per tenant in the database (a tenant override,
 * as the platform console writes it). Money is read from the API, never computed here. Synthetic data only.
 */

let h: Harness;
let seed: DemoSeed;
let j: Journey;
let receipts: ReceiptWorker;
let G: string;
let objects: FakeReceivablesObjectStore;
let manager: Credentials;
let auditor: Credentials;
const blocking: Array<Record<string, unknown>> = [];

/** A property manager made in the run (fee rules are changed by tenant admin and property manager, OQ-110). */
async function inviteStaff(role: 'PROPERTY_MANAGER' | 'AUDITOR'): Promise<Credentials> {
  const email = `browser.${role.toLowerCase()}.${randomBytes(4).toString('hex')}@example.test`;
  const pass = `Bm-${randomBytes(18).toString('base64url')}-9z`;
  const invited = await h.post('/tenant/invitations', j.adminToken, {
    email,
    role,
    propertyIds: [G],
  });
  if (invited.status !== 201) throw new Error(`invite ${role}: ${invited.status}`);
  const accepted = await acceptInviteRaw(h, email, { password: pass, displayName: `Browser ${role}` });
  if (accepted.status !== 200) throw new Error(`accept ${role}: ${accepted.status}`);
  return { email, password: pass };
}
const inviteManager = () => inviteStaff('PROPERTY_MANAGER');

/** The resident's token in the property (the quote is a consumer read). */
async function residentToken(): Promise<string> {
  const login = await h.post('/auth/login', null, {
    email: j.resident.email,
    password: j.resident.password,
    device: DEVICE,
  });
  return (
    await h.post('/auth/context', login.body.accessToken as string, {
      tenantId: seed.tenantId,
      propertyId: G,
      scope: 'tenant',
    })
  ).body.accessToken as string;
}

const setFlag = (key: string, enabled: boolean) =>
  sql(
    h,
    `INSERT INTO tenancy.feature_flag (id, tenant_id, key, enabled) VALUES (gen_random_uuid(), $1, $2, $3)
     ON CONFLICT (tenant_id, key) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()`,
    [seed.tenantId, key, enabled],
  );
const FLAGS = ['pay.convenience_fee', 'pay.settlement_import', 'rct.duplicate_reprint'];

async function axe(page: BrowserPage, label: string) {
  blocking.push(...(await j.axeHere(page, label)));
}
async function atWidth(page: BrowserPage, width: (typeof WIDTHS)[number]) {
  await page.setViewportSize({ width: width.width, height: width.height });
}
/** Keyboard only: Tab until the control with this accessible text has focus, then Enter. */
async function tabAndEnter(page: BrowserPage, text: string | RegExp) {
  await page.bringToFront();
  for (let i = 0; i < 160; i++) {
    await page.keyboard.press('Tab');
    const focused = await page.evaluate<string>(
      `(() => { const el = document.activeElement; return el ? (el.getAttribute('aria-label') || el.textContent || '').trim() : ''; })()`,
    );
    if (typeof text === 'string' ? focused === text : text.test(focused)) {
      await page.keyboard.press('Enter');
      return;
    }
  }
  throw new Error(`not reached by Tab: ${String(text)}`);
}
async function expectTabReach(page: BrowserPage, url: string, label: string) {
  const audit = await j.tabAudit(page, url);
  expect(audit.total, `${label}: controls`).toBeGreaterThan(0);
  expect(audit.unreached, `${label}: unreached by Tab`).toEqual([]);
  expect(audit.noFocus, `${label}: no visible focus`).toEqual([]);
}

async function residentInvoice(): Promise<string> {
  const res = await postInvoice(h, j.adminToken, G, unitBody(j.resident.unitId, [LINE]));
  if (res.status !== 201) throw new Error(`invoice: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.id as string;
}
async function cashReceipt(): Promise<string> {
  await residentInvoice();
  const accounts = await sql<{ id: string }>(
    h,
    `SELECT id FROM receivables.billable_account WHERE property_id = $1 AND unit_id = $2`,
    [G, j.resident.unitId],
  );
  const res = await h.req('post', `/properties/${G}/payments/offline`, {
    token: j.adminToken,
    body: { accountId: accounts[0]!.id, mode: 'cash', amountMinor: 1000, paymentDate: j.todayIst() },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  if (res.status !== 201) throw new Error(`cash: ${res.status} ${JSON.stringify(res.body)}`);
  await receipts.renderAll(G);
  return res.body.receipt.id as string;
}
/** An online payment captured through the fake gateway and the staff server-side verification (PAY-03). */
async function capturedOnline(): Promise<string> {
  const inv = await residentInvoice();
  const order = await h.req('post', `/properties/${G}/payments/online/orders`, {
    token: j.adminToken,
    body: { invoiceIds: [inv], method: 'upi' },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  if (order.status !== 201) throw new Error(`order: ${order.status} ${JSON.stringify(order.body)}`);
  const gateway = h.built.paymentGateway as FakePaymentGateway;
  const paid = await gateway.checkout(order.body.checkout.orderId as string);
  const verified = await h.req('post', `/properties/${G}/payments/${order.body.paymentId}/verify`, {
    token: j.adminToken,
    body: { gatewayPaymentId: paid.payment.paymentId },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  if (verified.status !== 200) throw new Error(`verify: ${verified.status} ${JSON.stringify(verified.body)}`);
  return paid.payment.paymentId;
}

beforeAll(async () => {
  const ports = await pickPorts();
  const apiOrigin = `http://127.0.0.1:${ports.apiPort}`;
  h = await startHarness({
    listen: true,
    port: ports.apiPort,
    corsOrigins: [ports.webOrigin],
    minClientVersion: '0.0.0',
    fakeCheckout: { returnOrigins: [ports.webOrigin] },
  });
  seed = await seedDemo({
    services: h.built.services,
    pool: h.built.pool,
    otp: h.otp,
    invites: h.invites,
    migrate: (text, params) => h.db.superPool.query(text, params),
  });
  G = seed.greenId;
  objects = h.built.receivablesObjects as FakeReceivablesObjectStore;
  j = await startJourney({
    h,
    seed,
    ...ports,
    // API-07: the settlement report is POSTed to the signed object-storage link, the fake signer's reserved host (CSP connect-src).
    webEnv: {
      NEXT_PUBLIC_FAKE_CHECKOUT_URL: `${apiOrigin}/dev/fake-checkout`,
      NEXT_PUBLIC_OBJECT_STORAGE_ORIGIN: 'https://uploads.invalid',
    },
  });
  receipts = receiptWorker(h, j.webOrigin);
  manager = await inviteManager();
  auditor = await inviteStaff('AUDITOR');
}, 1_500_000);

afterAll(async () => {
  await j?.close();
  await h?.close();
});

describe('Q-12 browser: with the three P1 flags off every slice 9 piece is absent and the P0 screens are as before', () => {
  for (const width of WIDTHS) {
    it(`Q-12 browser ${width.label}: settings show no fee card, the receipt no copies, the pay card no method, the settlement screen says it is not enabled`, async () => {
      for (const f of FLAGS) await setFlag(f, false);
      try {
        const receiptId = await cashReceipt();
        const inv = await residentInvoice();
        const { page } = await j.signIn(j.staff);
        await atWidth(page, width);
        await page.goto(`${j.webOrigin}/app/payments/settings`);
        await j.waitIdle(page);
        await j.waitForText(page, j.m('payments.settings.formTitle'));
        expect(await j.bodyText(page)).not.toContain(j.m('payments.fees.title'));
        await axe(page, `${width.label} settings off`);
        await page.goto(`${j.webOrigin}/app/payments/receipts/${receiptId}`);
        await j.waitIdle(page);
        await j.waitForText(page, j.m('payments.receipt.pdf'));
        expect(await j.bodyText(page)).not.toContain(j.m('payments.copies.title'));
        await axe(page, `${width.label} receipt off`);
        await page.goto(`${j.webOrigin}/app/payments/settlements`);
        await j.waitIdle(page);
        await j.waitForText(page, j.m('payments.settlements.disabled'));
        expect(await j.bodyText(page)).not.toContain(j.m('payments.settlements.importTitle'));
        await axe(page, `${width.label} settlements off`);
        const resident = await j.signIn(j.resident);
        await atWidth(resident.page, width);
        await resident.page.goto(`${j.webOrigin}/app/my-billing/invoices/${inv}`);
        await j.waitIdle(resident.page);
        await j.waitForText(resident.page, j.m('payments.pay.title'));
        expect(await j.bodyText(resident.page)).not.toContain(j.m('payments.pay.method'));
        await axe(resident.page, `${width.label} pay off`);
      } finally {
        for (const f of FLAGS) await setFlag(f, true);
      }
    });
  }
});

describe('PAY-09 browser: the convenience fee', () => {
  // I5 slice 9 fix (owner ruling R1): the fee flag is off at platform level; these tests switch it on for the tenant.
  beforeAll(async () => {
    await setFlag('pay.convenience_fee', true);
  });

  it('PAY-09 browser 1280x800: the property manager sets a card fee in the settings screen with the keyboard; the server stores it', async () => {
    const { page } = await j.signIn(manager);
    await atWidth(page, WIDTHS[1]);
    await page.goto(`${j.webOrigin}/app/payments/settings`);
    await j.waitIdle(page);
    await j.waitForText(page, j.m('payments.fees.title'));
    const card = page.getByRole('region', { name: j.m('payments.fees.title') });
    const group = card.getByRole('group', { name: j.m('payments.fees.method.card') });
    await group.getByLabel(j.m('payments.fees.bearer')).selectOption({ value: 'payer' });
    await group.getByLabel(j.m('payments.fees.percent')).fill('2');
    await tabAndEnter(page, j.m('payments.fees.save'));
    await j.waitForText(page, j.m('payments.fees.saved'));
    await axe(page, '1280 settings fees');
    const stored = await h.get(`/properties/${G}/payment-settings/convenience-fees`, j.adminToken);
    expect(stored.body.rules.card).toEqual({ bearer: 'payer', fixedMinor: 0, percentBp: 200 });
    await expectTabReach(page, `${j.webOrigin}/app/payments/settings`, 'settings with fees');
  });

  for (const width of WIDTHS) {
    it(`PAY-09 / API-04 browser ${width.label}: the resident chooses card and sees the server's fee and total; the checkout asks for that total`, async () => {
      const inv = await residentInvoice();
      const { page } = await j.signIn(j.resident);
      await atWidth(page, width);
      await page.goto(`${j.webOrigin}/app/my-billing/invoices/${inv}`);
      await j.waitIdle(page);
      await j.waitForText(page, j.m('payments.pay.method'));
      await page.getByLabel(j.m('payments.pay.method')).selectOption({ value: 'card' });
      const quote = await h.get(`/me/invoices/${inv}/pay-quote`, await residentToken(), {
        propertyId: G,
        method: 'card',
      });
      expect(quote.status, JSON.stringify(quote.body)).toBe(200);
      const line = quote.body.methods[0] as { convenienceFeeMinor: number; orderAmountMinor: number };
      expect(line.convenienceFeeMinor).toBeGreaterThan(0);
      await j.waitForText(page, j.money(String(line.orderAmountMinor), 'INR'));
      expect(await j.bodyText(page)).toContain(j.money(String(line.convenienceFeeMinor), 'INR'));
      await axe(page, `${width.label} pay with fee`);
      // C10: the fee line clears as soon as the amount changes (it was quoted for another amount), and returns for the open amount.
      await page.getByLabel(j.m('payments.pay.amount')).fill('5');
      for (let i = 0; i < 20 && (await j.bodyText(page)).includes(j.money(String(line.orderAmountMinor), 'INR')); i++)
        await page.waitForTimeout(100);
      expect(await j.bodyText(page)).not.toContain(j.money(String(line.orderAmountMinor), 'INR'));
      await page.getByLabel(j.m('payments.pay.amount')).fill('');
      await j.waitForText(page, j.money(String(line.orderAmountMinor), 'INR'));
      // B8: keyboard only at both widths.
      await tabAndEnter(page, j.m('payments.pay.submit'));
      await page.waitForURL(/\/dev\/fake-checkout\/order_[A-Za-z0-9]+\?/);
      await j.waitIdle(page);
      expect(await j.bodyText(page)).toContain(j.money(String(line.orderAmountMinor), 'INR'));
      await axe(page, `${width.label} fake checkout with fee`);
      await tabAndEnter(page, /^Pay /);
      await page.waitForURL(/\/app\/my-billing\/payments\/[0-9a-f-]{36}\/return$/);
      await j.waitIdle(page);
      await j.waitForText(page, j.m('payments.return.outcome.paid'));
      expect((await h.get(`/properties/${G}/invoices/${inv}`, j.adminToken)).body.status).toBe('paid');
    });
  }

  for (const width of WIDTHS) {
    it(`PAY-10 / OQ-08 browser ${width.label}: the daily collections show the day's fees as their own line`, async () => {
      const { page } = await j.signIn(j.staff);
      await atWidth(page, width);
      await page.goto(`${j.webOrigin}/app/payments/collections`);
      await j.waitIdle(page);
      const day = await h.get(`/properties/${G}/collections/daily/convenience-fees`, j.adminToken);
      expect(day.status).toBe(200);
      expect(day.body.convenienceFees.count).toBeGreaterThan(0);
      await j.waitForText(page, j.fmt(j.m('payments.fees.dayLine'), { count: day.body.convenienceFees.count }));
      await axe(page, `${width.label} collections with fees`);
    });
  }
});

describe('PAY-11 browser: settlement report import', () => {
  for (const width of WIDTHS) {
    it(`PAY-11 browser ${width.label}: the accountant uploads a report, imports it and reviews the flagged lines`, async () => {
      const gatewayPaymentId = await capturedOnline();
      const csv = Buffer.from(
        [
          'entity_id,type,amount,fee,tax,currency',
          `${gatewayPaymentId},payment,1,0,0,INR`,
          `pay_SYNTHWEB${width.width}AA,payment,500,0,0,INR`,
        ].join('\n'),
      );
      const { page } = await j.signIn(j.staff);
      await atWidth(page, width);
      // The signed upload goes to the object store's reserved host: the stub stores what the form sent under its key.
      await page.context().route(/https:\/\/uploads\.invalid\//, async (route) => {
        const key = new URL(route.request().url()).pathname.slice(1);
        objects.objects.set(key, { body: new Uint8Array(csv), contentType: 'text/csv' });
        await route.fulfill({ status: 204, body: '' });
      });
      await page.goto(`${j.webOrigin}/app/payments/settlements`);
      await j.waitIdle(page);
      await j.waitForText(page, j.m('payments.settlements.importTitle'));
      await axe(page, `${width.label} settlements`);
      await page
        .getByLabel(j.m('payments.settlements.file'))
        .setInputFiles({ name: 'settlement.csv', mimeType: 'text/csv', buffer: csv });
      await j.waitForText(page, j.fmt(j.m('payments.settlements.fileReady'), { name: 'settlement.csv' }));
      await page.getByLabel(j.m('payments.settlements.from')).fill(j.todayIst());
      await page.getByLabel(j.m('payments.settlements.to')).fill(j.todayIst());
      // B8: keyboard only at both widths.
      await tabAndEnter(page, j.m('payments.settlements.import'));
      await j.waitForText(page, j.m('payments.settlements.open'));
      const imports = await h.get(`/properties/${G}/settlements/imports`, j.adminToken, { limit: 1 });
      const imported = imports.body.items[0] as { id: string; flagged: number; counts: Record<string, number> };
      expect(imported.counts.amount_mismatch).toBe(1);
      expect(imported.counts.unknown).toBe(1);
      expect(imported.flagged).toBeGreaterThanOrEqual(2);
      await page.goto(`${j.webOrigin}/app/payments/settlements/${imported.id}`);
      await j.waitIdle(page);
      await j.waitForText(page, j.m('payments.settlements.flaggedHelp'));
      expect(await j.bodyText(page)).toContain(j.m('payments.settlements.outcome.unknown'));
      await page.getByLabel(j.m('payments.settlements.filter')).selectOption({ value: 'amount_mismatch' });
      await j.waitIdle(page);
      await j.waitForText(page, gatewayPaymentId);
      await axe(page, `${width.label} settlement import`);
      // R6: the period is settlement days and the import names the lag it was matched with.
      expect(await j.bodyText(page)).toContain(j.m('payments.settlements.lag'));
      await expectTabReach(page, `${j.webOrigin}/app/payments/settlements`, `${width.label} settlements`);
      await expectTabReach(
        page,
        `${j.webOrigin}/app/payments/settlements/${imported.id}`,
        `${width.label} settlement import`,
      );
    });
  }
});

describe('RCT-07 browser: re-print and re-send', () => {
  for (const width of WIDTHS) {
    it(`RCT-07 browser ${width.label}: staff re-print a receipt (a "Duplicate" copy with its own PDF link) and re-send it to the payer`, async () => {
      const receiptId = await cashReceipt();
      const { page } = await j.signIn(j.staff);
      await atWidth(page, width);
      await page.goto(`${j.webOrigin}/app/payments/receipts/${receiptId}`);
      await j.waitIdle(page);
      await j.waitForText(page, j.m('payments.copies.title'));
      await axe(page, `${width.label} receipt copies`);
      // B8: re-print, refresh and re-send by keyboard only, at both widths.
      await tabAndEnter(page, j.m('payments.copies.print'));
      await j.waitForText(page, j.m('payments.copies.printRequested'));
      expect(await receipts.renderCopies(G)).toContain('rendered');
      expect(receipts.marksOf(receiptId)).toContain('Duplicate');
      await tabAndEnter(page, j.m('payments.copies.refresh'));
      await j.waitForText(page, j.m('payments.copies.state.rendered'));
      const before = j.signedLinks.length;
      await Promise.all([
        page.context().waitForEvent('page'),
        page
          .getByRole('button', { name: j.m('payments.copies.pdf'), exact: true })
          .first()
          .click(),
      ]);
      for (let i = 0; i < 60 && j.signedLinks.slice(before).length === 0; i++) await page.waitForTimeout(500);
      expect(j.signedLinks.slice(before).some((u) => u.includes(`/receipts/${receiptId}/`))).toBe(true);
      await tabAndEnter(page, j.m('payments.copies.resend'));
      await j.waitForText(page, j.m('payments.copies.resendRequested'));
      await receipts.renderCopies(G);
      expect(await receipts.deliverCopies(G)).toContain('sent');
      await tabAndEnter(page, j.m('payments.copies.refresh'));
      await j.waitForText(page, j.m('payments.copies.delivery.sent'));
      await axe(page, `${width.label} receipt copies done`);
      await expectTabReach(
        page,
        `${j.webOrigin}/app/payments/receipts/${receiptId}`,
        `${width.label} receipt with copies`,
      );
    });
  }

  for (const width of WIDTHS) {
    it(`RCT-07 / R3 browser ${width.label}: the auditor sees the copies of a receipt but no re-print or re-send button`, async () => {
      const receiptId = await cashReceipt();
      const copy = await h.post(`/properties/${G}/receipts/${receiptId}/reprints`, j.adminToken, {});
      expect(copy.status, JSON.stringify(copy.body)).toBe(202);
      await receipts.renderCopies(G);
      const { page } = await j.signIn(auditor);
      await atWidth(page, width);
      await page.goto(`${j.webOrigin}/app/payments/receipts/${receiptId}`);
      await j.waitIdle(page);
      await j.waitForText(page, j.m('payments.copies.title'));
      await j.waitForText(page, j.m('payments.copies.state.rendered'));
      const buttons = (label: string) =>
        page.evaluate<number>(
          `[...document.querySelectorAll('button')].filter((b) => (b.textContent || '').trim() === ${JSON.stringify(label)}).length`,
        );
      expect(await buttons(j.m('payments.copies.print'))).toBe(0);
      expect(await buttons(j.m('payments.copies.resend'))).toBe(0);
      expect(await buttons(j.m('payments.copies.refresh'))).toBe(1);
      await axe(page, `${width.label} receipt copies auditor`);
    });
  }
});

describe('NFR-15 browser accessibility of the slice 9 screens', () => {
  it('NFR-15: no page visited had a serious or critical axe violation', () => {
    expect(blocking).toEqual([]);
  });
});
