import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedDemo, type DemoSeed } from '../scripts/seed-core';
import { drainMemberInvitations } from './support/consumers';
import { expectNoticeDelivered } from './support/e2e-notices';
import { receiptWorker, type ReceiptWorker } from './support/e2e-receipts';
import { startHarness, type Harness } from './support/harness';
import { LINE, postInvoice, sql, unitBody } from './support/receivables-s2';
import { accountOf } from './support/receivables-s3';
import {
  WIDTHS,
  pickPorts,
  startJourney,
  type BrowserPage,
  type Credentials,
  type Journey,
} from './support/browser-journey';
import { acceptInviteRaw, login, switchTo } from './support/world';

/**
 * E2E-03, E2E-04 and E2E-05 in the browser (I5 slice 8; BRD section 12). The E2E-02 harness: a throwaway PostgreSQL, the
 * migrations and the demo seed (with its fake gateway credentials), the API on a free port with the fake gateway's local checkout
 * step, and the production build of the web app (built with that step's address) driven in Chromium. Users are made here with
 * passwords generated in the run (never printed). The worker's steps are driven from the outbox: the run poster and invoice
 * notifier (e2e-worker.ts) and the receipt renderer and notifier (e2e-receipts.ts). Money is checked against the API and the
 * ledger, never computed in the browser. Each journey runs at 360 and 1280 px; axe runs on every page visited (a serious or
 * critical violation fails); the online payment of E2E-03 at 1280 px is done with the keyboard only.
 */

let h: Harness;
let seed: DemoSeed;
let j: Journey;
let receipts: ReceiptWorker;
let G: string;
let frontDesk: Credentials;
let manager: Credentials;
let second: Credentials & { unitId: string; unitCode: string };
const blocking: Array<Record<string, unknown>> = [];
const units: Record<string, string> = {};

const password = () => `Bm-${randomBytes(18).toString('base64url')}-9z`;
const address = (prefix: string) => `${prefix}.${randomBytes(4).toString('hex')}@example.test`;

async function invite(role: 'FRONT_DESK' | 'PROPERTY_MANAGER' | 'TENANT_ADMIN', name: string): Promise<Credentials> {
  const email = address(`browser.${role.toLowerCase()}`);
  const pass = password();
  // A tenant administrator is tenant-wide (no property list).
  const scope = role === 'TENANT_ADMIN' ? {} : { propertyIds: [G] };
  const invited = await h.post('/tenant/invitations', j.adminToken, { email, role, ...scope });
  if (invited.status !== 201) throw new Error(`invite ${role}: ${invited.status}`);
  const accepted = await acceptInviteRaw(h, email, { password: pass, displayName: name });
  if (accepted.status !== 200) throw new Error(`accept ${role}: ${accepted.status}`);
  return { email, password: pass };
}

/** A second resident, made the primary occupant of one flat through the residency API (as the journey makes the first). */
async function resident(unitCode: string, name: string) {
  const email = address('browser.resident2');
  const pass = password();
  const csv = [
    'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary',
    `${name},,${email},en,,,,,,`,
  ].join('\n');
  const imported = await h
    .req('post', `/properties/${G}/members/import?invite=true`, {
      token: j.adminToken,
      headers: { 'content-type': 'text/csv' },
    })
    .send(csv);
  if (imported.status !== 200) throw new Error(`import: ${imported.status}`);
  await drainMemberInvitations(h);
  const accepted = await acceptInviteRaw(h, email, { password: pass, displayName: name });
  if (accepted.status !== 200) throw new Error(`accept resident: ${accepted.status}`);
  const members = await h.get(`/properties/${G}/members`, j.adminToken, { q: name, limit: 10 });
  const memberId = (members.body.items as Array<{ id: string; name: string }>).find((m) => m.name === name)!.id;
  const made = await h.post(`/properties/${G}/units/${units[unitCode]}/primary-contact`, j.adminToken, {
    memberId,
    effectiveDate: j.todayIst(),
  });
  if (made.status !== 200 && made.status !== 201) throw new Error(`primary: ${made.status}`);
  return { email, password: pass, unitId: units[unitCode]!, unitCode };
}

async function invoiceFor(unitCode: string): Promise<{ id: string; number: string; totalMinor: string }> {
  const res = await postInvoice(h, j.adminToken, G, unitBody(units[unitCode]!, [LINE]));
  if (res.status !== 201) throw new Error(`invoice: ${res.status} ${JSON.stringify(res.body)}`);
  return { id: res.body.id, number: res.body.number, totalMinor: String(res.body.totalMinor) };
}

const invoice = async (id: string) => (await h.get(`/properties/${G}/invoices/${id}`, j.adminToken)).body;
const account = async (unitCode: string) => (await accountOf(h, G, units[unitCode]!))!;

async function axe(page: BrowserPage, label: string) {
  blocking.push(...(await j.axeHere(page, label)));
}

async function atWidth(page: BrowserPage, width: (typeof WIDTHS)[number]) {
  await page.setViewportSize({ width: width.width, height: width.height });
}

/** Keyboard only: Tab until the control with this accessible text has focus, then Enter. */
async function tabAndEnter(page: BrowserPage, text: string | RegExp) {
  await page.bringToFront();
  for (let i = 0; i < 120; i++) {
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

async function receiptOfPayment(paymentId: string) {
  const rows = await sql<{ id: string; number: string; state: string; seq: number; series: string }>(
    h,
    `SELECT id, number, state, sequence_no AS seq, number_series_id::text AS series FROM receivables.receipt WHERE payment_id = $1`,
    [paymentId],
  );
  return rows;
}

/** BR-MNY-04: every account's cached balance and advance equal its ledger. */
async function expectLedgerEqualsCache(label: string) {
  const rows = await sql<{ id: string; b: string; a: string; lb: string; la: string }>(
    h,
    `SELECT a.id, a.balance_minor::text AS b, a.advance_balance_minor::text AS a,
            COALESCE(sum(l.balance_delta), 0)::text AS lb, COALESCE(sum(l.advance_delta), 0)::text AS la
       FROM receivables.billable_account a LEFT JOIN receivables.ledger_entry l ON l.account_id = a.id
      WHERE a.property_id = $1 GROUP BY a.id`,
    [G],
  );
  for (const r of rows) expect([r.b, r.a], `${label}: ${r.id}`).toEqual([r.lb, r.la]);
}

/**
 * The public page in a context with no one signed in: the token only in the fragment, never in a request URL. Fix pass: at the
 * journey's width (B6); no session refresh or token request on the page and the fragment cleared once read (architect m6).
 */
async function verifyInBrowser(
  link: string,
  expected: string,
  label: string,
  width: (typeof WIDTHS)[number] = WIDTHS[1],
) {
  const page = await j.anonymousPage({ width: width.width, height: width.height });
  const urls: string[] = [];
  page.on('request', (r) => urls.push(r.url()));
  await page.goto(link);
  await j.waitIdle(page);
  await j.waitForText(page, expected);
  await axe(page, `verify ${label} ${width.label}`);
  const token = new URL(link).hash.slice(1);
  expect(token.length).toBeGreaterThan(20);
  expect(urls.filter((u) => u.includes(token))).toEqual([]);
  expect(
    urls.filter((u) => /\/api\/v1\/(auth|me)(\/|\?|$)/.test(u)),
    'no session activity',
  ).toEqual([]);
  expect(new URL(page.url()).hash, 'the fragment is cleared').toBe('');
  expect(page.url()).not.toContain(token);
  await page.close();
}

/** RCT-01 / API-07 (B3): the PDF button opens a short-lived signed link under the receipt's UUID key (never its number). */
async function opensReceiptPdf(page: BrowserPage, button: string, receiptId: string) {
  const before = j.signedLinks.length;
  await Promise.all([
    page.context().waitForEvent('page'),
    page.getByRole('button', { name: button, exact: true }).click(),
  ]);
  const fresh = () => j.signedLinks.slice(before).filter((u) => u.includes(receiptId));
  for (let i = 0; i < 60 && fresh().length === 0; i++) await page.waitForTimeout(500);
  expect(fresh().length, `signed links requested: ${j.signedLinks.slice(before).join(' ')}`).toBeGreaterThan(0);
  expect(fresh().every((u) => /^https:\/\/(downloads|objects)\.invalid\//.test(u))).toBe(true);
}

/** BR-PAY-02 (B2): what one account's money rows number (payments, allocations, ledger entries). */
async function moneyRowsOf(accountId: string) {
  const [r] = await sql<{ payments: string; allocations: string; ledger: string }>(
    h,
    `SELECT (SELECT count(*) FROM receivables.payment WHERE account_id = $1)::text AS payments,
            (SELECT count(*) FROM receivables.payment_allocation a JOIN receivables.payment p ON p.id = a.payment_id
              WHERE p.account_id = $1)::text AS allocations,
            (SELECT count(*) FROM receivables.ledger_entry WHERE account_id = $1)::text AS ledger`,
    [accountId],
  );
  return r!;
}

const gatewayEvent = async (eventId: string) =>
  sql<{ outcome: string | null; signature_valid: boolean; processed_at: Date | null }>(
    h,
    `SELECT outcome, signature_valid, processed_at FROM receivables.gateway_event WHERE gateway_event_id = $1`,
    [eventId],
  );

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
  j = await startJourney({
    h,
    seed,
    ...ports,
    webEnv: { NEXT_PUBLIC_FAKE_CHECKOUT_URL: `${apiOrigin}/dev/fake-checkout` },
  });
  receipts = receiptWorker(h, j.webOrigin);
  const all = await h.get(`/properties/${G}/units`, j.adminToken, { limit: 200 });
  for (const u of all.body.items as Array<{ id: string; code: string }>) units[u.code] = u.id;
  frontDesk = await invite('FRONT_DESK', 'Browser Front Desk');
  manager = await invite('PROPERTY_MANAGER', 'Browser Manager');
  second = await resident('B-106', 'Browser Second Resident');
}, 1_500_000);

afterAll(async () => {
  await j?.close();
  await h?.close();
});

describe('E2E-03 browser: online payment through the fake hosted checkout', () => {
  for (const width of WIDTHS) {
    it(`E2E-03 browser ${width.label}: the resident pays an invoice; the signed webhook marks it paid; the receipt with the next number is delivered through the notification fake; the balance is zero; a replayed webhook changes nothing; the verification link shows VALID`, async () => {
      const inv = await invoiceFor(j.resident.unitCode);
      const [{ mx: before }] = (await sql<{ mx: string | null }>(
        h,
        `SELECT max(sequence_no)::text AS mx FROM receivables.receipt WHERE property_id = $1`,
        [G],
      )) as [{ mx: string | null }];
      const { page } = await j.signIn(j.resident);
      await atWidth(page, width);
      await page.goto(`${j.webOrigin}/app/my-billing/invoices/${inv.id}`);
      await j.waitIdle(page);
      await j.waitForText(page, j.m('payments.pay.title'));
      await axe(page, `${width.label} my invoice`);
      // PAY-03: before the webhook, nothing the browser did changed the invoice.
      if (width.width === 1280) {
        // Keyboard only: the whole payment path is done with Tab and Enter.
        await tabAndEnter(page, j.m('payments.pay.submit'));
      } else {
        await page.getByRole('button', { name: j.m('payments.pay.submit'), exact: true }).click();
      }
      await page.waitForURL(/\/dev\/fake-checkout\/order_[A-Za-z0-9]+\?/);
      await j.waitIdle(page);
      expect(await j.bodyText(page)).toContain(j.money(inv.totalMinor, 'INR'));
      await axe(page, `${width.label} fake checkout`);
      expect((await invoice(inv.id)).status).toBe('posted');
      if (width.width === 1280) await tabAndEnter(page, /^Pay /);
      else await page.getByRole('button', { name: /^Pay / }).click();
      await page.waitForURL(/\/app\/my-billing\/payments\/[0-9a-f-]{36}\/return$/);
      await j.waitIdle(page);
      await j.waitForText(page, j.m('payments.return.outcome.paid'));
      await axe(page, `${width.label} payment return`);
      const paymentId = page.url().split('/').slice(-2)[0]!;

      // The webhook made it paid; the ledger balance of the account is zero (BR-MNY-04).
      expect((await invoice(inv.id)).status).toBe('paid');
      // B1: it was the signed webhook that applied it (its gateway event valid and applied), not the return page's verify.
      const delivery = h.fakeCheckout!.deliveries.filter((d) => d.eventId).at(-1)!;
      expect(delivery.deferred).toBe(false);
      const [applied] = await gatewayEvent(delivery.eventId);
      expect(applied).toMatchObject({ signature_valid: true, outcome: 'applied' });
      expect(applied!.processed_at).not.toBeNull();
      expect(await account(j.resident.unitCode)).toMatchObject({ balance: '0', advance: '0' });
      await expectLedgerEqualsCache('E2E-03');
      const [receipt] = await receiptOfPayment(paymentId);
      expect(receipt).toMatchObject({ state: 'issued' });
      expect(receipt!.seq).toBe(Number(before ?? '0') + 1);
      expect(await j.bodyText(page)).toContain(receipt!.number);

      // RCT-01 / RCT-05: the worker renders the PDF and delivers it through the notification port fake.
      expect(await receipts.renderAll(G)).toContain('rendered');
      expect(await receipts.deliverAll(G)).toContain('sent');
      const sent = receipts.deliveriesOf(seed.tenantId, receipt!.id);
      expect(sent.length, JSON.stringify(sent)).toBeGreaterThan(0);
      expect(sent.every((d) => d.templateKey === 'receivables.receipt.issued')).toBe(true);
      // B3: the delivery went out on the resident's email channel.
      expect(sent.map((d) => d.channel)).toContain('email');

      // BR-PAY-02: the same delivery again changes nothing (B2: the account's payments, allocations and ledger rows counted).
      const accountId = (await account(j.resident.unitCode)).id;
      const rowsBefore = await moneyRowsOf(accountId);
      const replay = await h
        .req('post', `/webhooks/payments/razorpay/${delivery.tenantId}/${delivery.credentialId}`, {
          headers: {
            'content-type': 'application/json',
            'x-razorpay-signature': delivery.signature,
            'x-razorpay-event-id': delivery.eventId,
          },
        })
        .send(Buffer.from(delivery.rawBody).toString('utf8'));
      expect(replay.status).toBe(200);
      expect(await receiptOfPayment(paymentId)).toHaveLength(1);
      expect(await account(j.resident.unitCode)).toMatchObject({ balance: '0', advance: '0' });
      expect(await moneyRowsOf(accountId)).toEqual(rowsBefore);
      expect(await gatewayEvent(delivery.eventId)).toHaveLength(1);
      // The webhook use case names the replay a duplicate (one event row, processed once).
      const again = await h.built.services.receivables.online.handleWebhook(
        {
          tenantId: delivery.tenantId,
          credentialId: delivery.credentialId,
          rawBody: delivery.rawBody,
          signature: delivery.signature,
          eventId: delivery.eventId,
        },
        { requestId: `e2e03-replay-${width.label}`, ip: '127.0.0.1', userAgent: null },
      );
      expect(again).toMatchObject({ ok: true, value: { outcome: 'duplicate' } });
      expect(await moneyRowsOf(accountId)).toEqual(rowsBefore);

      // The receipt under /me with its PDF through a signed link (UUID key; B3: opened from my receipts).
      await page.goto(`${j.webOrigin}/app/my-billing/receipts`);
      await j.waitIdle(page);
      await j.waitForText(page, receipt!.number);
      await axe(page, `${width.label} my receipts`);
      await opensReceiptPdf(page, j.fmt(j.m('payments.receipt.pdfOf'), { number: receipt!.number }), receipt!.id);
      await page.goto(`${j.webOrigin}/app/my-billing/payments`);
      await j.waitIdle(page);
      await j.waitForText(page, receipt!.number);
      await axe(page, `${width.label} my payments`);
      // I7 slice 9 (I7.md Journeys, A15 add-only): the receipt notice went through the real pipeline: queued, sent by the fake
      // email provider, and visible in the resident's in-app centre (the screen shows its rendered title).
      const residentToken = await switchTo(h, (await login(h, j.resident.email, j.resident.password)).accessToken, {
        tenantId: seed.tenantId,
        propertyId: G,
      });
      await expectNoticeDelivered(h, {
        tenantId: seed.tenantId,
        memberId: j.resident.memberId,
        templateKey: 'receivables.receipt.issued',
        dataKey: 'receiptId',
        id: receipt!.id,
        token: residentToken,
        page: { j, page },
      });
      await axe(page, `${width.label} notification centre`);
      await page.close();

      // B3: the staff receipt detail opens the same PDF through its own signed link.
      const staff = await j.signIn(j.staff);
      await atWidth(staff.page, width);
      await staff.page.goto(`${j.webOrigin}/app/payments/receipts/${receipt!.id}`);
      await j.waitIdle(staff.page);
      await j.waitForText(staff.page, receipt!.number);
      await opensReceiptPdf(staff.page, j.m('payments.receipt.pdf'), receipt!.id);
      await staff.page.close();

      // RCT-08: the printed verification link opens the public page and shows VALID (B6: at the journey's width).
      const link = receipts.linkOf(receipt!.id)!;
      expect(link).toMatch(new RegExp(`^${j.webOrigin}/verify/receipts#`));
      await verifyInBrowser(link, j.m('payments.verify.status.VALID'), width.label, width);
    }, 600_000);
  }

  it('E2E-03 browser 360x800 (B1, architect m8, PAY-03, BR-PAY-01): with the webhook deferred the browser returns first; the return page’s server-to-server verify marks the invoice paid; the late webhook is a duplicate', async () => {
    const width = WIDTHS[0];
    const inv = await invoiceFor(j.resident.unitCode);
    const { page } = await j.signIn(j.resident);
    await atWidth(page, width);
    await page.goto(`${j.webOrigin}/app/my-billing/invoices/${inv.id}`);
    await j.waitIdle(page);
    await page.getByRole('button', { name: j.m('payments.pay.submit'), exact: true }).click();
    await page.waitForURL(/\/dev\/fake-checkout\/order_[A-Za-z0-9]+\?/);
    await j.waitIdle(page);
    const port = h.fakeCheckout!;
    port.deferWebhooks = true;
    try {
      await page.getByRole('button', { name: /^Pay / }).click();
      await page.waitForURL(/\/app\/my-billing\/payments\/[0-9a-f-]{36}\/return$/);
    } finally {
      port.deferWebhooks = false;
    }
    const deferred = port.deliveries.at(-1)!;
    expect(deferred.deferred).toBe(true);
    await j.waitIdle(page);
    await j.waitForText(page, j.m('payments.return.outcome.paid'));
    // Nothing of the webhook has arrived: the verify route alone settled it.
    expect(await gatewayEvent(deferred.eventId)).toEqual([]);
    expect((await invoice(inv.id)).status).toBe('paid');
    const paymentId = page.url().split('/').slice(-2)[0]!;
    const [receipt] = await receiptOfPayment(paymentId);
    expect(receipt).toMatchObject({ state: 'issued' });
    await expectLedgerEqualsCache('E2E-03 verify path');
    const accountId = (await account(j.resident.unitCode)).id;
    const rowsBefore = await moneyRowsOf(accountId);
    const late = await h
      .req('post', `/webhooks/payments/razorpay/${deferred.tenantId}/${deferred.credentialId}`, {
        headers: {
          'content-type': 'application/json',
          'x-razorpay-signature': deferred.signature,
          'x-razorpay-event-id': deferred.eventId,
        },
      })
      .send(Buffer.from(deferred.rawBody).toString('utf8'));
    expect(late.status).toBe(200);
    const [row] = await gatewayEvent(deferred.eventId);
    expect(row).toMatchObject({ signature_valid: true, outcome: 'duplicate' });
    expect(await receiptOfPayment(paymentId)).toHaveLength(1);
    expect(await moneyRowsOf(accountId)).toEqual(rowsBefore);
    await page.close();
  }, 600_000);
});

describe('E2E-04 browser: offline payments, a cheque for two invoices bounced', () => {
  it('E2E-04 browser: the property manager turns credit on receipt on in the payment settings screen', async () => {
    const { page } = await j.signIn(manager);
    await page.goto(`${j.webOrigin}/app/payments/settings`);
    await j.waitIdle(page);
    await j.waitForText(page, j.m('payments.settings.creditOnReceipt'));
    await axe(page, 'payment settings');
    await page.getByLabel(j.m('payments.settings.creditOnReceipt')).check();
    await page.getByRole('button', { name: j.m('common.save'), exact: true }).click();
    await j.waitForText(page, j.m('payments.settings.saved'));
    const settings = await h.get(`/properties/${G}/payment-settings`, j.adminToken);
    expect(settings.body.creditOnReceipt).toBe(true);
    await page.close();
  }, 300_000);

  const flats: Record<string, [string, string]> = { '1280x800': ['B-102', 'B-103'], '360x800': ['B-104', 'B-105'] };
  for (const width of WIDTHS) {
    it(`E2E-04 browser ${width.label}: front desk records cash; the accountant records a cheque for two invoices; it is deposited and bounced; the allocations reverse, the invoices reopen, the receipt shows cancelled (public page CANCELLED) and the audit log shows each step`, async () => {
      const [cashFlat, chequeFlat] = flats[width.label]!;
      const cashInvoice = await invoiceFor(cashFlat);
      const first = await invoiceFor(chequeFlat);
      const secondInvoice = await invoiceFor(chequeFlat);

      // Front desk: cash for one flat (within the limit: a receipt at once).
      const desk = await j.signIn(frontDesk);
      await atWidth(desk.page, width);
      await desk.page.goto(`${j.webOrigin}/app/payments/record`);
      await j.waitIdle(desk.page);
      await j.waitForText(desk.page, j.m('payments.record.cashOnly'));
      await desk.page.getByLabel(j.m('payments.field.account')).selectOption({ label: `Unit ${cashFlat}` });
      await desk.page.getByLabel(j.m('payments.field.amountRupees')).fill('1180');
      await desk.page.getByRole('button', { name: j.m('payments.record.preview'), exact: true }).click();
      await j.waitForText(desk.page, j.m('payments.record.previewTitle'));
      expect(await j.bodyText(desk.page)).toContain(cashInvoice.number);
      // Architect m5: within the cash limit the server says it posts at once.
      expect(await j.bodyText(desk.page)).toContain(j.m('payments.record.atOnce'));
      await axe(desk.page, `${width.label} record cash`);
      await desk.page.getByRole('button', { name: j.m('payments.record.submit'), exact: true }).click();
      await j.waitForText(desk.page, j.m('payments.record.recorded'));
      expect((await invoice(cashInvoice.id)).status).toBe('paid');
      // B5: the cash receipt exists and its recorder is the front desk user.
      const deskUser = (await login(h, frontDesk.email, frontDesk.password)).userId;
      const accountantUser = (await login(h, j.staff.email, j.staff.password)).userId;
      const cashList = await h.get(`/properties/${G}/payments`, j.adminToken, {
        accountId: (await account(cashFlat)).id,
        mode: 'cash',
        limit: 10,
      });
      const cashPayment = (cashList.body.items as Array<{ id: string; recordedBy: string; receipt: unknown }>)[0]!;
      expect(cashPayment.recordedBy).toBe(deskUser);
      const [cashReceipt] = await receiptOfPayment(cashPayment.id);
      expect(cashReceipt).toMatchObject({ state: 'issued' });
      await desk.page.goto(`${j.webOrigin}/app/payments/collections`);
      await j.waitIdle(desk.page);
      await j.waitForText(desk.page, j.m('payments.collections.ownOnly'));
      await axe(desk.page, `${width.label} collections front desk`);
      await desk.page.close();

      // Accountant: a cheque for the two invoices of another flat (credit on receipt: both paid at received).
      const opening = await account(chequeFlat);
      const chequeNo = `${width.width}${randomBytes(2).toString('hex')}`.toUpperCase();
      const acc = await j.signIn(j.staff);
      const page = acc.page;
      await atWidth(page, width);
      await page.goto(`${j.webOrigin}/app/payments/record`);
      await j.waitIdle(page);
      await page.getByLabel(j.m('payments.field.account')).selectOption({ label: `Unit ${chequeFlat}` });
      await page.getByLabel(j.m('payments.field.mode')).selectOption({ value: 'cheque' });
      await page.getByLabel(j.m('payments.field.amountRupees')).fill('2360');
      await page.getByLabel(j.m('payments.field.bankName'), { exact: true }).fill('Synthetic Test Bank');
      await page.getByLabel(j.m('payments.field.chequeNumber')).fill(chequeNo);
      await page.getByLabel(j.m('payments.field.chequeDate')).fill(j.todayIst());
      await page.getByRole('button', { name: j.m('payments.record.preview'), exact: true }).click();
      await j.waitForText(page, secondInvoice.number);
      expect(await j.bodyText(page)).toContain(first.number);
      await axe(page, `${width.label} record cheque`);
      await page.getByRole('button', { name: j.m('payments.record.submit'), exact: true }).click();
      await j.waitForText(page, j.m('payments.record.recorded'));
      expect((await invoice(first.id)).status).toBe('paid');
      expect((await invoice(secondInvoice.id)).status).toBe('paid');
      const payments = await h.get(`/properties/${G}/payments`, j.adminToken, { mode: 'cheque', limit: 50 });
      const cheque = (payments.body.items as Array<{ id: string; cheque: { number: string } }>).find(
        (p) => p.cheque.number === chequeNo,
      )!;
      const [provisional] = await receiptOfPayment(cheque.id);
      expect(provisional).toMatchObject({ state: 'provisional' });
      await receipts.renderAll(G);
      const link = receipts.linkOf(provisional!.id)!;
      await verifyInBrowser(link, j.m('payments.verify.status.SUBJECT_TO_REALISATION'), `${width.label} cheque`, width);

      // The cheque register: deposited, then bounced with a reason.
      await page.goto(`${j.webOrigin}/app/payments/cheques`);
      await j.waitIdle(page);
      const card = () => page.getByRole('region', { name: new RegExp(chequeNo) });
      await card()
        .getByRole('button', { name: j.m('payments.cheques.to.deposited'), exact: true })
        .click();
      await j.waitForText(page, j.m('payments.state.deposited'));
      await axe(page, `${width.label} cheque register`);
      await card().getByLabel(j.m('payments.cheques.bounceReason')).fill('Funds insufficient');
      await card()
        .getByRole('button', { name: j.m('payments.cheques.to.bounced'), exact: true })
        .click();
      await j.waitForText(page, j.m('payments.cheques.bouncedHelp'));

      // Allocations reversed, invoices reopened, the receipt cancelled keeping its number.
      expect((await invoice(first.id)).status).toBe('posted');
      expect((await invoice(secondInvoice.id)).status).toBe('posted');
      // B5: nothing paid on either invoice and the account back at its opening figure (no bounce charge configured).
      expect((await invoice(first.id)).amountPaidMinor).toBe(0);
      expect((await invoice(secondInvoice.id)).amountPaidMinor).toBe(0);
      expect(await account(chequeFlat)).toMatchObject({ balance: opening.balance, advance: opening.advance });
      const detail = await h.get(`/properties/${G}/payments/${cheque.id}`, j.adminToken);
      expect(detail.body).toMatchObject({ state: 'bounced', allocatedMinor: 0, allocations: [] });
      const [cancelled] = await receiptOfPayment(cheque.id);
      expect(cancelled).toMatchObject({ state: 'cancelled', number: provisional!.number });
      await expectLedgerEqualsCache('E2E-04');
      await page.goto(`${j.webOrigin}/app/payments/receipts/${cancelled!.id}`);
      await j.waitIdle(page);
      await j.waitForText(page, j.m('payments.receipt.cancelledHelp'));
      expect(await j.bodyText(page)).toContain(j.m('payments.cancelledCause.cheque_bounced'));
      await axe(page, `${width.label} receipt cancelled`);
      await page.goto(`${j.webOrigin}/app/payments/${cheque.id}`);
      await j.waitIdle(page);
      await j.waitForText(page, 'Funds insufficient');
      await axe(page, `${width.label} payment detail`);
      await verifyInBrowser(link, j.m('payments.verify.status.CANCELLED'), `${width.label} bounced`, width);

      // The audit log shows each step.
      await page.goto(`${j.webOrigin}/app/audit`);
      await j.waitIdle(page);
      const audit = await j.bodyText(page);
      for (const action of [
        'receivables.payment.recorded',
        'receivables.receipt.issued',
        'receivables.cheque.deposited',
        'receivables.cheque.bounced',
        'receivables.receipt.cancelled',
      ])
        expect(audit, action).toContain(action);
      const rows = await h.get('/audit-logs', j.adminToken, { entityId: cheque.id, limit: 100 });
      const actions = (rows.body.items as Array<{ action: string }>).map((r) => r.action);
      expect(actions).toEqual(
        expect.arrayContaining([
          'receivables.payment.recorded',
          'receivables.cheque.deposited',
          'receivables.cheque.bounced',
        ]),
      );
      // B4: filtered by this journey's ids, with the actor of each step.
      type AuditRow = { action: string; actorUserId: string | null };
      const auditOf = async (entityId: string) =>
        (await h.get('/audit-logs', j.adminToken, { entityId, limit: 100 })).body.items as AuditRow[];
      const actorOf = (rows: AuditRow[], action: string) => rows.find((r) => r.action === action)?.actorUserId;
      const chequeRows = await auditOf(cheque.id);
      for (const action of [
        'receivables.payment.recorded',
        'receivables.cheque.deposited',
        'receivables.cheque.bounced',
      ])
        expect(actorOf(chequeRows, action), action).toBe(accountantUser);
      const receiptRows = await auditOf(cancelled!.id);
      expect(receiptRows.map((r) => r.action)).toEqual(
        expect.arrayContaining(['receivables.receipt.issued', 'receivables.receipt.cancelled']),
      );
      expect(actorOf(receiptRows, 'receivables.receipt.cancelled')).toBe(accountantUser);
      const cashRows = await auditOf(cashPayment.id);
      expect(actorOf(cashRows, 'receivables.payment.recorded')).toBe(deskUser);
      const cashReceiptRows = await auditOf(cashReceipt!.id);
      expect(actorOf(cashReceiptRows, 'receivables.receipt.issued')).toBe(deskUser);
      await axe(page, `${width.label} audit`);
      await page.close();
    }, 600_000);
  }
});

describe('E2E-05 browser: partial payment, overpayment as advance, applied by the next run', () => {
  it('E2E-05 browser: the property manager allows part payments in the payment settings screen', async () => {
    const { page } = await j.signIn(manager);
    await page.goto(`${j.webOrigin}/app/payments/settings`);
    await j.waitIdle(page);
    await j.waitForText(page, j.m('payments.settings.partialPaymentsEnabled'));
    await page.getByLabel(j.m('payments.settings.partialPaymentsEnabled')).check();
    await page.getByRole('button', { name: j.m('common.save'), exact: true }).click();
    await j.waitForText(page, j.m('payments.settings.saved'));
    expect((await h.get(`/properties/${G}/payment-settings`, j.adminToken)).body.partialPaymentsEnabled).toBe(true);
    await page.close();
  }, 300_000);

  const advances: Array<{ unitCode: string }> = [];
  for (const width of WIDTHS) {
    it(`E2E-05 browser ${width.label}: a resident pays 40% online, then the accountant records the rest plus INR 500; the invoice is paid and INR 500 sits as advance`, async () => {
      const who =
        width.width === 1280
          ? { creds: j.resident, unitCode: j.resident.unitCode }
          : { creds: second, unitCode: second.unitCode };
      const inv = await invoiceFor(who.unitCode);
      expect(inv.totalMinor).toBe('118000');
      const { page } = await j.signIn(who.creds);
      await atWidth(page, width);
      await page.goto(`${j.webOrigin}/app/my-billing/invoices/${inv.id}`);
      await j.waitIdle(page);
      await page.getByLabel(j.m('payments.pay.amount')).fill('472');
      await page.getByRole('button', { name: j.m('payments.pay.submit'), exact: true }).click();
      await page.waitForURL(/\/dev\/fake-checkout\//);
      await j.waitIdle(page);
      expect(await j.bodyText(page)).toContain(j.money('47200', 'INR'));
      await page.getByRole('button', { name: /^Pay / }).click();
      await page.waitForURL(/\/return$/);
      await j.waitForText(page, j.m('payments.return.outcome.paid'));
      expect(await invoice(inv.id)).toMatchObject({ status: 'partially_paid', amountPaidMinor: 47_200 });
      await page.close();

      const acc = await j.signIn(j.staff);
      await atWidth(acc.page, width);
      await acc.page.goto(`${j.webOrigin}/app/payments/record`);
      await j.waitIdle(acc.page);
      await acc.page.getByLabel(j.m('payments.field.account')).selectOption({ label: `Unit ${who.unitCode}` });
      await acc.page.getByLabel(j.m('payments.field.mode')).selectOption({ value: 'upi' });
      await acc.page.getByLabel(j.m('payments.field.amountRupees')).fill('1208');
      await acc.page.getByLabel(j.m('payments.field.reference')).fill(`UPI-E2E05-${width.width}`);
      await acc.page.getByRole('button', { name: j.m('payments.record.preview'), exact: true }).click();
      await j.waitForText(acc.page, j.m('payments.record.previewTitle'));
      // The preview is the server's: 708 to the invoice, 500 as advance.
      expect(await j.bodyText(acc.page)).toContain(j.money('50000', 'INR'));
      expect(await j.bodyText(acc.page)).toContain(j.money('70800', 'INR'));
      await acc.page.getByRole('button', { name: j.m('payments.record.submit'), exact: true }).click();
      await j.waitForText(acc.page, j.m('payments.record.recorded'));
      expect(await invoice(inv.id)).toMatchObject({ status: 'paid', amountPaidMinor: 118_000 });
      expect(await account(who.unitCode)).toMatchObject({ balance: '0', advance: '50000' });
      await expectLedgerEqualsCache('E2E-05 overpayment');
      await acc.page.close();
      advances.push({ unitCode: who.unitCode });
    }, 600_000);
  }

  it('E2E-05 browser: the next invoice run, previewed and posted through the staff run screens, applies each INR 500 advance', async () => {
    expect(advances).toHaveLength(2);
    const { page } = await j.signIn(j.staff);
    await page.goto(`${j.webOrigin}/app/billing/runs`);
    await j.waitIdle(page);
    await page.getByLabel(j.m('billing.runs.period')).fill(j.todayIst());
    await page.getByRole('button', { name: j.m('billing.runs.preview'), exact: true }).click();
    await page.waitForURL(/\/app\/billing\/runs\/[0-9a-f-]{36}$/);
    await j.waitIdle(page);
    await axe(page, 'run detail');
    await page.getByRole('button', { name: j.m('billing.runs.post'), exact: true }).click();
    const posted = j.fmt(j.m('billing.runs.posted'), { n: 200 });
    await j.driveWorkerUntil(page, async () => (await j.bodyText(page)).includes(posted));
    for (const a of advances) {
      const acct = await account(a.unitCode);
      expect(acct.advance, a.unitCode).toBe('0');
      const recurring = await sql<{ status: string; paid: string }>(
        h,
        `SELECT status, amount_paid_minor::text AS paid FROM receivables.invoice
          WHERE account_id = (SELECT id FROM receivables.billable_account WHERE unit_id = $1 AND property_id = $2)
            AND source = 'recurring'`,
        [units[a.unitCode], G],
      );
      expect(
        recurring.map((r) => [r.status, r.paid]),
        a.unitCode,
      ).toEqual([['partially_paid', '50000']]);
    }
    await expectLedgerEqualsCache('E2E-05 after the run');
    await page.close();
  }, 900_000);
});

describe('I5 slice 8 browser accessibility: axe on every payment screen at both widths', () => {
  for (const width of WIDTHS) {
    it(`E2E-03 / E2E-04 / E2E-05 browser axe ${width.label}: the staff payment screens, the consumer payment screens and every page the journeys visited have no serious or critical violation`, async () => {
      const staff = await j.signIn(j.staff);
      const pay = await h.get(`/properties/${G}/payments`, j.adminToken, { limit: 1 });
      const rec = await h.get(`/properties/${G}/receipts`, j.adminToken, { limit: 1 });
      const paymentId = (pay.body.items as Array<{ id: string }>)[0]!.id;
      const receiptId = (rec.body.items as Array<{ id: string }>)[0]!.id;
      const staffReport = await j.axeRoutes(
        staff.page,
        [
          '/app/payments',
          '/app/payments/all',
          '/app/payments/record',
          '/app/payments/approvals',
          '/app/payments/cheques',
          '/app/payments/reversals',
          `/app/payments/${paymentId}`,
          '/app/payments/receipts',
          `/app/payments/receipts/${receiptId}`,
          '/app/payments/collections',
          '/app/payments/settings',
          '/app/payments/template',
          '/app/billing/settings',
          '/app/billing/series',
        ],
        width,
      );
      const consumer = await j.signIn(j.resident);
      const consumerReport = await j.axeRoutes(
        consumer.page,
        ['/app/my-billing', '/app/my-billing/payments', '/app/my-billing/receipts'],
        width,
      );
      const anon = await j.anonymousPage();
      await anon.setViewportSize({ width: width.width, height: width.height });
      await anon.goto(`${j.webOrigin}/verify/receipts`);
      const publicReport = await j.axeHere(anon, `${width.label} verify without a token`);
      expect([...staffReport.blocking, ...consumerReport.blocking, ...publicReport]).toEqual([]);
    }, 900_000);
  }

  it('E2E-03 / E2E-04 / E2E-05 browser axe: no page visited by the journeys had a serious or critical violation', () => {
    expect(blocking, JSON.stringify(blocking, null, 2)).toEqual([]);
  });

  it('E2E-04 / PAY-07 / PAY-08 / PAY-01 browser (B7): the approvals queue with a pending approval, the reversal queue with a waiting request, the filled settings and credential forms, and the pay and return pages pass axe at both widths and are reached by Tab with a visible focus; the exact receipt-number search finds the receipt', async () => {
    // A front-desk cash payment above the limit: the record screen says it waits for approval (architect m5) and records it pending.
    const over = await invoiceFor('B-107');
    const desk = await j.signIn(frontDesk);
    await desk.page.goto(`${j.webOrigin}/app/payments/record`);
    await j.waitIdle(desk.page);
    await desk.page.getByLabel(j.m('payments.field.account')).selectOption({ label: 'Unit B-107' });
    await desk.page.getByLabel(j.m('payments.field.amountRupees')).fill('25000');
    await desk.page.getByRole('button', { name: j.m('payments.record.preview'), exact: true }).click();
    await j.waitForText(desk.page, j.m('payments.record.onConfirmation'));
    await axe(desk.page, 'record cash above the limit');
    await desk.page.getByRole('button', { name: j.m('payments.record.submit'), exact: true }).click();
    await j.waitForText(desk.page, j.m('payments.record.recorded'));
    expect((await invoice(over.id)).status).toBe('posted');
    await desk.page.close();

    // A waiting reversal request on a successful payment (requested through the API by the accountant).
    const accountantToken = (await login(h, j.staff.email, j.staff.password)).accessToken;
    const paid = await invoiceFor('B-108');
    const upi = await h.req('post', `/properties/${G}/payments/offline`, {
      token: accountantToken,
      body: {
        accountId: (await account('B-108')).id,
        mode: 'upi',
        amountMinor: Number(paid.totalMinor),
        paymentDate: j.todayIst(),
        reference: `UPI-B7-${randomBytes(3).toString('hex')}`,
      },
      headers: { 'Idempotency-Key': `b7-${randomBytes(8).toString('hex')}` },
    });
    expect(upi.status, JSON.stringify(upi.body)).toBe(201);
    const requested = await h.req('post', `/properties/${G}/payments/${upi.body.id as string}/reversal-requests`, {
      token: accountantToken,
      body: { reason: 'Recorded against the wrong flat' },
      headers: { 'Idempotency-Key': `b7r-${randomBytes(8).toString('hex')}` },
    });
    expect(requested.status, JSON.stringify(requested.body)).toBe(201);

    const staff = await j.signIn(j.staff);
    const reports: Array<Record<string, unknown>> = [];
    for (const width of WIDTHS) {
      await atWidth(staff.page, width);
      await staff.page.goto(`${j.webOrigin}/app/payments/approvals`);
      await j.waitIdle(staff.page);
      await j.waitForText(staff.page, j.m('payments.approvals.confirm'));
      reports.push(...(await j.axeHere(staff.page, `${width.label} approvals with a pending approval`)));
      await staff.page.goto(`${j.webOrigin}/app/payments/reversals`);
      await j.waitIdle(staff.page);
      await j.waitForText(staff.page, 'Recorded against the wrong flat');
      reports.push(...(await j.axeHere(staff.page, `${width.label} reversal queue with a waiting request`)));
    }
    for (const url of ['/app/payments/approvals', '/app/payments/reversals']) {
      const audit = await j.tabAudit(staff.page, `${j.webOrigin}${url}`);
      console.log(
        `keyboard ${url}: controls=${audit.total} unreached=${audit.unreached.length} noFocus=${audit.noFocus.length}`,
      );
      expect(audit.unreached, url).toEqual([]);
      expect(audit.noFocus, url).toEqual([]);
      expect(audit.total, url).toBeGreaterThan(0);
    }

    // The exact receipt-number search, with and without the prefix (OQ-170).
    const rec = await h.get(`/properties/${G}/receipts`, j.adminToken, { limit: 1 });
    const number = (rec.body.items as Array<{ number: string }>)[0]!.number;
    for (const typed of [number, number.slice(number.indexOf('/') + 1)]) {
      await staff.page.goto(`${j.webOrigin}/app/payments/receipts`);
      await j.waitIdle(staff.page);
      await staff.page.getByLabel(j.m('payments.receipts.number')).fill(typed);
      await staff.page.getByRole('button', { name: j.m('billing.invoice.apply'), exact: true }).click();
      await j.waitForText(staff.page, number);
      // Exact (OQ-170): the one receipt of that number is listed, nothing else.
      const listed = await staff.page.evaluate<number>(
        `document.querySelectorAll('a[href^="/app/payments/receipts/"]').length`,
      );
      expect(listed, typed).toBe(1);
    }
    await staff.page.close();

    // The settings and credential forms filled (nothing saved) at both widths, then keyboard on the screen. The credential is
    // written by the tenant administrator only (OQ-73), so a tenant administrator fills both.
    const manager = await j.signIn(await invite('TENANT_ADMIN', 'Browser Tenant Admin'));
    for (const width of WIDTHS) {
      await atWidth(manager.page, width);
      await manager.page.goto(`${j.webOrigin}/app/payments/settings`);
      await j.waitIdle(manager.page);
      await j.waitForText(manager.page, j.m('payments.settings.backdateLimitDays'));
      await manager.page.getByLabel(j.m('payments.settings.backdateLimitDays')).fill('45');
      await manager.page.getByLabel(j.m('payments.settings.onlineOrderValidityMinutes')).fill('60');
      await manager.page.getByLabel(j.m('payments.credential.keyId')).first().fill('rzp_test_B7FILLED01');
      await manager.page.getByLabel(j.m('payments.credential.keySecret')).first().fill('b7-filled-not-saved');
      await manager.page.getByLabel(j.m('payments.credential.webhookSecret')).first().fill('b7-filled-not-saved');
      reports.push(...(await j.axeHere(manager.page, `${width.label} settings and credential forms filled`)));
    }
    const settingsAudit = await j.tabAudit(manager.page, `${j.webOrigin}/app/payments/settings`);
    expect(settingsAudit.unreached).toEqual([]);
    expect(settingsAudit.noFocus).toEqual([]);
    await manager.page.close();

    // The pay card and the return page (keyboard and axe at both widths).
    const inv = await invoiceFor(j.resident.unitCode);
    const resident = await j.signIn(j.resident);
    for (const width of WIDTHS) {
      await atWidth(resident.page, width);
      await resident.page.goto(`${j.webOrigin}/app/my-billing/invoices/${inv.id}`);
      await j.waitIdle(resident.page);
      await j.waitForText(resident.page, j.m('payments.pay.title'));
      reports.push(...(await j.axeHere(resident.page, `${width.label} pay card`)));
    }
    const payAudit = await j.tabAudit(resident.page, `${j.webOrigin}/app/my-billing/invoices/${inv.id}`);
    expect(payAudit.unreached).toEqual([]);
    expect(payAudit.noFocus).toEqual([]);
    await resident.page.getByRole('button', { name: j.m('payments.pay.submit'), exact: true }).click();
    await resident.page.waitForURL(/\/dev\/fake-checkout\//);
    await j.waitIdle(resident.page);
    await resident.page.getByRole('button', { name: /^Pay / }).click();
    await resident.page.waitForURL(/\/return$/);
    await j.waitForText(resident.page, j.m('payments.return.outcome.paid'));
    const returnUrl = resident.page.url();
    for (const width of WIDTHS) {
      await atWidth(resident.page, width);
      await resident.page.goto(returnUrl);
      await j.waitIdle(resident.page);
      reports.push(...(await j.axeHere(resident.page, `${width.label} return page`)));
    }
    const returnAudit = await j.tabAudit(resident.page, returnUrl);
    expect(returnAudit.unreached).toEqual([]);
    expect(returnAudit.noFocus).toEqual([]);
    await resident.page.close();
    expect(reports, JSON.stringify(reports, null, 2)).toEqual([]);
  }, 900_000);

  it('E2E-04 browser keyboard: every control of the record and cheque screens is reached by Tab with a visible focus indicator', async () => {
    const { page } = await j.signIn(j.staff);
    for (const url of [`${j.webOrigin}/app/payments/record`, `${j.webOrigin}/app/payments/cheques`]) {
      const audit = await j.tabAudit(page, url);
      console.log(
        `keyboard ${url}: controls=${audit.total} unreached=${audit.unreached.length} noFocus=${audit.noFocus.length}`,
      );
      expect(audit.unreached, url).toEqual([]);
      expect(audit.noFocus, url).toEqual([]);
      expect(audit.total).toBeGreaterThan(0);
    }
  }, 600_000);
});
