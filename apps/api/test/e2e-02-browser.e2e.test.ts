import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedDemo, type DemoSeed } from '../scripts/seed-core';
import { communicationsPipeline } from './support/e2e-communications';
import { expectNoticeDelivered } from './support/e2e-notices';
import { drainInvoiceNotices } from './support/e2e-worker';
import { startHarness, type Harness } from './support/harness';
import { login, switchTo } from './support/world';
import {
  CONSUMER_BILLING_ROUTES,
  STAFF_BILLING_ROUTES,
  WIDTHS,
  pickPorts,
  startJourney,
  type BrowserPage,
  type Journey,
} from './support/browser-journey';

/**
 * E2E-02 in the browser (I4 slice 8 part 4). The harness starts a throwaway PostgreSQL, migrates, runs the demo seed, starts
 * the API on a free port and the production build of the web app on another, then drives Chromium through the web sign-in
 * screen. Two users are created by the harness itself (a generated password each, never printed): a staff accountant on
 * Green Meadows and a resident who is the primary occupant of one flat. The worker steps (run poster, invoice notifier,
 * invoice PDF renderer) are driven from the outbox, as the API journey does.
 *
 * Accessibility (axe, serious and critical fail the test) and keyboard reach (every interactive control on the run preview,
 * invoice detail and my-invoices screens reached by Tab, with a visible focus indicator) run in the same harness.
 */

let h: Harness;
let seed: DemoSeed;
let j: Journey;

beforeAll(async () => {
  const ports = await pickPorts();
  // The web client sends its own version (0.1.0); the minimum is the configured default (env.example: 0.0.0).
  h = await startHarness({
    listen: true,
    port: ports.apiPort,
    corsOrigins: [ports.webOrigin],
    minClientVersion: '0.0.0',
  });
  seed = await seedDemo({
    services: h.built.services,
    pool: h.built.pool,
    otp: h.otp,
    invites: h.invites,
    migrate: (text, params) => h.db.superPool.query(text, params),
  });
  j = await startJourney({ h, seed, ...ports });
}, 1_500_000);

afterAll(async () => {
  await j?.close();
  await h?.close();
});

describe('E2E-02 browser setup: the harness users', () => {
  it('E2E-02 browser setup: the accountant is invited and accepts; the resident is invited and becomes the primary occupant of one flat that is not A-101', () => {
    expect(j.staff.email).toMatch(/@example\.test$/);
    expect(j.resident.unitCode).toMatch(/^[A-Z]-\d{3}$/);
    expect(j.resident.unitCode).not.toBe('A-101');
    expect(j.resident.primary).toBe(true);
  });
});

describe('E2E-02 browser staff: Green Meadows monthly run', () => {
  it('E2E-02 browser staff: signs in on the web sign-in screen, previews 200 items and 0 exceptions, posts, sees the run reach posted', async () => {
    const { page } = await j.signIn(j.staff);
    await page.goto(`${j.webOrigin}/app/billing/runs`);
    await page.getByLabel(j.m('billing.runs.period')).fill(j.todayIst());
    await page.getByRole('button', { name: j.m('billing.runs.preview'), exact: true }).click();
    await page.waitForURL(/\/app\/billing\/runs\/[0-9a-f-]{36}$/);
    j.runId = page.url().split('/').pop() ?? '';
    await page.goto(`${j.webOrigin}/app/billing/runs`);
    await j.waitIdle(page);
    expect(await j.bodyText(page)).toContain(
      j.fmt(j.m('billing.runs.counts'), { ready: 200, posted: 0, exception: 0, skipped: 0 }),
    );

    await page.goto(`${j.webOrigin}/app/billing/runs/${j.runId}`);
    await j.waitIdle(page);
    await page.getByRole('button', { name: j.m('billing.runs.post'), exact: true }).click();
    const posted = j.fmt(j.m('billing.runs.posted'), { n: 200 });
    await j.driveWorkerUntil(page, async () => (await j.bodyText(page)).includes(posted));
    expect(await j.bodyText(page)).toContain(posted);
    await page.close();
  }, 600_000);

  it('E2E-02 browser staff: opens the resident invoice, its PDF link is keyed by UUID and is served through the signed link', async () => {
    const { page, context } = await j.signIn(j.staff);
    const resident = await j.residentInvoice();
    j.invoiceId = resident.id;
    await j.renderPdf(resident.id);
    await page.goto(`${j.webOrigin}/app/billing/invoices/${resident.id}`);
    await j.waitIdle(page);
    expect(await j.bodyText(page)).toContain(resident.number);
    const [pdf] = await Promise.all([
      context.waitForEvent('page'),
      page.getByRole('button', { name: j.m('billing.invoice.pdf'), exact: true }).click(),
    ]);
    // The signed link the page opened: the browser requested a link under the invoice's UUID key, never its number.
    const link = /^https:\/\/(downloads|objects)\.invalid\/.*invoices\/[0-9a-f-]{36}\.pdf/;
    for (let i = 0; i < 60 && !j.signedLinks.some((u) => link.test(u)); i++) await page.waitForTimeout(500);
    const served = j.signedLinks.filter((u) => link.test(u));
    expect(served.length, `signed links requested: ${j.signedLinks.join(' ')}`).toBeGreaterThan(0);
    expect(served[0]).not.toContain(resident.number);
    await pdf.close();
    await page.close();
  }, 300_000);
});

describe('E2E-02 browser resident: my invoices and statement', () => {
  it('E2E-02 browser resident: signs in, sees the new invoice with the amount the server returned, opens it and the statement', async () => {
    const resident = await j.residentInvoice();
    const { page } = await j.signIn(j.resident);
    await page.goto(`${j.webOrigin}/app/my-billing/invoices`);
    await j.waitIdle(page);
    const listed = await j.bodyText(page);
    expect(
      listed.includes(j.money(resident.totalMinor, resident.currency)),
      `amount ${j.money(resident.totalMinor, resident.currency)} on the list: ${listed}`,
    ).toBe(true);
    await page
      .getByRole('link', { name: j.m('billing.consumer.view'), exact: true })
      .first()
      .click();
    await page.waitForURL(new RegExp(`/app/my-billing/invoices/${resident.id}$`));
    await j.waitIdle(page);
    // The invoice loads after the route changes; the amount is the server's total (Money), and it must stay on the screen.
    await j.waitForText(page, j.money(resident.totalMinor, resident.currency));
    // The statement is opened from the dues screen (My dues), which lists the resident's accounts.
    await page.goto(`${j.webOrigin}/app/my-billing`);
    await j.waitIdle(page);
    await page
      .getByRole('link', { name: j.m('billing.consumer.statementLink'), exact: true })
      .first()
      .click();
    await page.waitForURL(/\/app\/my-billing\/accounts\/[0-9a-f-]{36}$/);
    await j.waitIdle(page);
    // The heading arrives after the account loads; the statement for the default range (this month to today) is shown
    // when the resident presses Show.
    await j.waitForText(page, j.m('billing.consumer.statementTitle'));
    await page.getByRole('button', { name: j.m('billing.statement.show'), exact: true }).click();
    await j.waitForText(page, j.m('billing.statement.title'));
    await j.waitForText(page, j.m('billing.statement.entryType.invoice_posted'));
    await page.close();
  }, 300_000);
});

describe('E2E-02 browser notify (I7 slice 9): the invoice notice through the real pipeline', () => {
  it('E2E-02 browser notify / COM-01: the resident’s invoice issued notice is queued, sent by the fake email provider and shown in the in-app centre', async () => {
    const resident = await j.residentInvoice();
    await drainInvoiceNotices(h, seed.greenId);
    await communicationsPipeline(h).run(seed.tenantId);
    const token = await switchTo(h, (await login(h, j.resident.email, j.resident.password)).accessToken, {
      tenantId: seed.tenantId,
      propertyId: seed.greenId,
    });
    const { page } = await j.signIn(j.resident);
    await expectNoticeDelivered(h, {
      tenantId: seed.tenantId,
      memberId: j.resident.memberId,
      templateKey: 'receivables.invoice.issued',
      dataKey: 'invoiceId',
      id: resident.id,
      token,
      page: { j, page },
    });
    await page.close();
  }, 600_000);
});

describe('E2E-02 browser accessibility: axe on every billing route', () => {
  for (const width of WIDTHS) {
    it(`E2E-02 browser axe: staff billing routes at ${width.width}x${width.height} have no serious or critical violation`, async () => {
      const { page } = await j.signIn(j.staff);
      const report = await j.axeRoutes(page, await STAFF_BILLING_ROUTES(j), width);
      expect(report.blocking, JSON.stringify(report.blocking, null, 2)).toEqual([]);
    }, 900_000);

    it(`E2E-02 browser axe: consumer billing routes at ${width.width}x${width.height} have no serious or critical violation`, async () => {
      const { page } = await j.signIn(j.resident);
      const report = await j.axeRoutes(page, await CONSUMER_BILLING_ROUTES(j), width);
      expect(report.blocking, JSON.stringify(report.blocking, null, 2)).toEqual([]);
    }, 900_000);
  }
});

describe('E2E-02 browser keyboard: visible focus on the run preview, invoice detail and my invoices', () => {
  it('E2E-02 browser keyboard: every interactive control is reached by Tab and has a visible focus indicator', async () => {
    const staff = await j.signIn(j.staff);
    const resident = await j.signIn(j.resident);
    const screens: Array<{ name: string; page: BrowserPage; url: string }> = [
      { name: 'run preview', page: staff.page, url: `${j.webOrigin}/app/billing/runs` },
      { name: 'run detail', page: staff.page, url: `${j.webOrigin}/app/billing/runs/${j.runId}` },
      { name: 'invoice detail', page: staff.page, url: `${j.webOrigin}/app/billing/invoices/${j.invoiceId}` },
      { name: 'my invoices', page: resident.page, url: `${j.webOrigin}/app/my-billing/invoices` },
    ];
    for (const screen of screens) {
      const audit = await j.tabAudit(screen.page, screen.url);
      console.log(
        `keyboard ${screen.name}: controls=${audit.total} unreached=${audit.unreached.length} noFocus=${audit.noFocus.length}`,
      );
      expect(audit.unreached, `${screen.name}: not reached by Tab`).toEqual([]);
      expect(audit.noFocus, `${screen.name}: no visible focus indicator`).toEqual([]);
      expect(audit.total, `${screen.name}: interactive controls found`).toBeGreaterThan(0);
    }
  }, 900_000);
});
