import { randomBytes } from 'node:crypto';
import { BookingNotifier, BookingScheduledJobs } from '@propsquare/application-bookings';
import { PgBookingsUnitOfWork, TenantTxBookingJobsUnitOfWork } from '@propsquare/infrastructure-bookings';
import { UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { seedDemo, type DemoSeed } from '../scripts/seed-core';
import { decidedNotices } from './support/e2e-communications';
import { expectNoticeDelivered } from './support/e2e-notices';
import { putAmenityWrite } from './support/amenity';
import {
  WIDTHS,
  pickPorts,
  startJourney,
  type BrowserPage,
  type Credentials,
  type Journey,
} from './support/browser-journey';
import { drainMemberInvitations } from './support/consumers';
import { depositConsumers } from './support/deposits';
import { seedPlatformAdmin, startHarness, TEST_PASSWORD, type Harness } from './support/harness';
import { LINE, newKey, postInvoice, sql, unitBody } from './support/receivables-s2';
import { accountOf } from './support/receivables-s3';
import { refundConsumers } from './support/refunds';
import { expectMoneyIdentities, sagaConsumers } from './support/saga';
import { acceptInviteRaw, login, switchTo } from './support/world';

/**
 * I6 slice 10: E2E-06 and E2E-08 (BRD section 12) in the browser and over the API, with the paid booking rules the screens carry
 * (BR-BKG-03 late payment, BKG-12 deposit release, BR-BKG-06 defaulter block and staff override). The E2E-02 harness: a
 * throwaway PostgreSQL, the migrations and the demo seed (Green Meadows Party Hall: per slot 1,500.00 with the seeded 18 per cent
 * charge head, deposit 5,000.00, staff approval; Meadows Club: the free shared Club Pool), the API on a free port with the fake
 * gateway's local checkout step, and the production web build driven in Chromium. The worker's consumers (payment saga, refunds,
 * deposit releases, booking notices, the reminder dispatcher) are driven as the worker drives them, with the harness's injected
 * clock (OQ-241, OQ-242: anyone signs in again after the clock moves). Every amount is the server's; nothing is computed in the
 * browser. Each journey runs at 360 and 1280 px; axe runs on every screen visited (a serious or critical violation fails); at
 * 1280 px the primary actions are done with the keyboard only. Synthetic data only.
 */

const KEK = Buffer.alloc(32, 7);
const ids = new UuidV7Generator();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let h: Harness;
let seed: DemoSeed;
let j: Journey;
let G: string;
let C: string;
let tenantAdmin: Credentials;
let manager: Credentials;
let second: Credentials & { unitId: string; memberId: string };
let debtor: Credentials & { unitId: string; memberId: string };
let clubMember: Credentials & { memberId: string };
/** A second active club member whose bookings fill the pool (only active members book; the seeded club members are not invited). */
let clubFiller: Credentials & { memberId: string };
let platformEmail: string;
let hall: string;
let pool: string;
const units: Record<string, string> = {};
const blocking: Array<Record<string, unknown>> = [];

const address = (prefix: string) => `${prefix}.${randomBytes(4).toString('hex')}@example.test`;
/** The property day (Asia/Kolkata) of an instant: dates in the property zone, from the injected clock (OQ-241). */
const istDay = (at: Date) => new Date(at.getTime() + 330 * 60_000).toISOString().slice(0, 10);
const plusDays = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const hhmm = (iso: string) => new Date(new Date(iso).getTime() + 330 * 60_000).toISOString().slice(11, 16);

/** OQ-242: a token at the current injected clock, cached while the clock stays within ten minutes of its issue. */
const tokens = new Map<string, { token: string; at: number }>();
async function tokenOf(who: Credentials, propertyId: string): Promise<string> {
  const key = `${who.email}|${propertyId}`;
  const now = h.clock.now().getTime();
  const cached = tokens.get(key);
  if (cached && now >= cached.at && now - cached.at < 10 * 60_000) return cached.token;
  // The journey's own users carry their own sign-in secret (never printed).
  const signed = await login(h, who.email, (who as Credentials & { password: string }).password);
  const token = await switchTo(h, signed.accessToken, { tenantId: seed.tenantId, propertyId });
  tokens.set(key, { token, at: now });
  return token;
}

async function invite(role: 'PROPERTY_MANAGER' | 'TENANT_ADMIN', name: string): Promise<Credentials> {
  const email = address(`s10.${role.toLowerCase()}`);
  const scope = role === 'TENANT_ADMIN' ? {} : { propertyIds: [G] };
  const invited = await h.post('/tenant/invitations', j.adminToken, { email, role, ...scope });
  if (invited.status !== 201) throw new Error(`invite ${role}: ${invited.status}`);
  const accepted = await acceptInviteRaw(h, email, { password: TEST_PASSWORD, displayName: name });
  if (accepted.status !== 200) throw new Error(`accept ${role}: ${accepted.status}`);
  return { email, password: TEST_PASSWORD };
}

/** A member of `propertyId` made through the residency API (MEM-03); in Green Meadows the primary occupant of `unitCode`. */
async function member(propertyId: string, name: string, unitCode: string | null) {
  const email = address('s10.member');
  const header = 'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary';
  const memberNo = unitCode ? '' : `S10-${randomBytes(3).toString('hex').toUpperCase()}`;
  const csv = [header, `${name},,${email},en,${memberNo},,,,,`].join('\n');
  const imported = await h
    .req('post', `/properties/${propertyId}/members/import?invite=true`, {
      token: j.adminToken,
      headers: { 'content-type': 'text/csv' },
    })
    .send(csv);
  if (imported.status !== 200) throw new Error(`import: ${imported.status} ${JSON.stringify(imported.body)}`);
  await drainMemberInvitations(h);
  const accepted = await acceptInviteRaw(h, email, { password: TEST_PASSWORD, displayName: name });
  if (accepted.status !== 200) throw new Error(`accept member: ${accepted.status}`);
  const members = await h.get(`/properties/${propertyId}/members`, j.adminToken, { q: name, limit: 10 });
  const memberId = (members.body.items as Array<{ id: string; name: string }>).find((m) => m.name === name)!.id;
  if (unitCode) {
    const made = await h.post(`/properties/${propertyId}/units/${units[unitCode]}/primary-contact`, j.adminToken, {
      memberId,
      effectiveDate: istDay(h.clock.now()),
    });
    if (made.status !== 200 && made.status !== 201) throw new Error(`primary: ${made.status}`);
  }
  return { email, password: TEST_PASSWORD, memberId, unitId: unitCode ? units[unitCode]! : '' };
}

async function amenityNamed(propertyId: string, name: string): Promise<string> {
  const res = await h.get(`/properties/${propertyId}/amenities`, j.adminToken, { limit: 100 });
  const found = (res.body.items as Array<{ id: string; name: string }>).find((a) => a.name === name);
  if (!found) throw new Error(`no amenity ${name}`);
  return found.id;
}

type Slot = { startsAt: string; endsAt: string; state: string; remainingCapacity: number | null };

/** BKG-01: the server's slots of one property day (the availability read, never computed here). */
async function slotsOn(propertyId: string, amenityId: string, day: string, token: string): Promise<Slot[]> {
  const res = await h.get(`/properties/${propertyId}/amenities/${amenityId}/availability`, token, {
    from: day,
    to: plusDays(day, 1),
  });
  if (res.status !== 200) throw new Error(`availability: ${res.status} ${JSON.stringify(res.body)}`);
  return (res.body.slots as Slot[]).filter((s) => istDay(new Date(s.startsAt)) === day);
}

/** The first free slot whose start lies `fromH` to `toH` hours after the injected clock. */
async function freeSlotBetween(propertyId: string, amenityId: string, fromH: number, toH: number, token: string) {
  const now = h.clock.now().getTime();
  for (let d = 0; d <= Math.ceil(toH / 24) + 1; d++) {
    for (const s of await slotsOn(propertyId, amenityId, plusDays(istDay(h.clock.now()), d), token)) {
      const lead = Date.parse(s.startsAt) - now;
      if (s.state === 'free' && lead >= fromH * HOUR && lead < toH * HOUR) return s;
    }
  }
  throw new Error(`no free slot ${fromH}h to ${toH}h ahead`);
}

const quote = (token: string, propertyId: string, body: object) =>
  h.req('post', `/properties/${propertyId}/bookings/quote`, { token, body });
const book = (token: string, propertyId: string, body: object) =>
  h.req('post', `/properties/${propertyId}/bookings`, { token, body, headers: { 'Idempotency-Key': newKey(h) } });

/** Quote, then book with the quote's terms hash (API-04: every amount from the server). */
async function quoteAndBook(token: string, propertyId: string, body: Record<string, unknown>, extra: object = {}) {
  const q = await quote(token, propertyId, body);
  expect(q.status, JSON.stringify(q.body)).toBe(200);
  const res = await book(token, propertyId, { ...body, acceptedTermsHash: q.body.termsHash, ...extra });
  return { q, res };
}

const staffBooking = async (bookingId: string, propertyId = G) =>
  (await h.get(`/properties/${propertyId}/bookings/${bookingId}`, await tokenOf(tenantAdmin, propertyId))).body;

/** R37 / OQ-308: the payment decision on the member's own read (`/me`) and on the staff read of one booking. */
async function decisionOf(bookingId: string, memberToken: string, propertyId = G) {
  const mine = await h.get(`/me/bookings/${bookingId}`, memberToken, { propertyId });
  expect(mine.status, JSON.stringify(mine.body)).toBe(200);
  return { mine: mine.body.paymentDecision, staff: (await staffBooking(bookingId, propertyId)).paymentDecision };
}

/** PAY-03: the capture at the fake gateway and its signed webhook (as the hosted checkout step delivers it). */
async function captureOrder(orderId: string) {
  const c = await h.fakeCheckout!.complete(orderId, 'captured');
  const res = await h
    .req('post', `/webhooks/payments/razorpay/${seed.tenantId}/${c.credentialId}`, {
      headers: {
        'content-type': 'application/json',
        'x-razorpay-signature': c.signature,
        'x-razorpay-event-id': c.eventId,
      },
    })
    .send(Buffer.from(c.rawBody).toString('utf8'));
  expect(res.status).toBe(200);
}

/**
 * BKG-10: the booking notices the worker requests, as the real Communications intake decided them (R25 M1: the requests written to
 * the bookings outbox go through intake and dispatch; ids and keys only).
 */
const notices: Array<{ templateKey: string; memberId: string | null; bookingId: string }> = [];
let notifier: BookingNotifier;
let decided: ReturnType<typeof decidedNotices>;
async function deliverBookingNotices(bookingId: string) {
  const rows = await sql<{ id: string; type: string; tenant_id: string; property_id: string | null; payload: never }>(
    h,
    `SELECT id, type, tenant_id, property_id, payload FROM bookings.outbox_event
      WHERE type = ANY($1::text[]) AND payload->>'bookingId' = $2 ORDER BY occurred_at, id`,
    [BookingNotifier.eventTypes, bookingId],
  );
  for (const r of rows)
    await notifier.handle({
      eventId: r.id,
      eventType: r.type,
      tenantId: r.tenant_id,
      propertyId: r.property_id,
      payload: r.payload,
    });
  const all = await decided.sync();
  notices.splice(
    0,
    notices.length,
    ...all.map((n) => ({
      templateKey: n.templateKey,
      memberId: n.memberId,
      bookingId: String(n.data.bookingId ?? ''),
    })),
  );
}

/** BKG-10: one reminder batch of the tenant at the simulated time `at` (the scheduler's tenant child, ps_app, RLS). */
async function dispatchReminders(at: Date) {
  return withTenantTransaction(h.db.appPool, { tenantId: seed.tenantId }, (tx) =>
    new BookingScheduledJobs({
      uow: new TenantTxBookingJobsUnitOfWork(tx, { kek: KEK, ids, clock: { now: () => at } }),
      clock: { now: () => at },
      ids,
      batchSize: 500,
      flags: { isEnabled: async () => false },
    }).dispatchReminderBatch(seed.tenantId),
  );
}

async function setFlag(key: string, enabled: boolean) {
  const signed = await login(h, platformEmail);
  const platform = await switchTo(h, signed.accessToken, { scope: 'platform' });
  const res = await h.put('/platform/feature-flags', platform, { key, enabled, tenantId: seed.tenantId });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

/** Fix F17 (arch m9): the tenant's value of a flag now (its own row, else the platform default), restored after a journey. */
async function flagValue(key: string): Promise<boolean> {
  const rows = await sql<{ enabled: boolean }>(
    h,
    `SELECT enabled FROM tenancy.feature_flag WHERE key = $1 AND (tenant_id = $2 OR tenant_id IS NULL)
      ORDER BY tenant_id NULLS LAST LIMIT 1`,
    [key, seed.tenantId],
  );
  return rows[0]?.enabled ?? false;
}

/** Fix F17 (ct m2): every browser context a journey opens is closed and the injected clock reset, even when it fails. */
const openContexts: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  h?.clock.reset();
  for (const c of openContexts.splice(0)) await c.close().catch(() => undefined);
});

/**
 * Fix F17 (ct m5): the browser's clock pinned to the injected clock (time flows on from there) wherever the journey moves
 * time, so the browser and the server agree on "now" (the screens also read the server's time from /health, fix F4).
 */
type PageClock = { clock: { install(o: { time: Date }): Promise<void>; fastForward(ms: number): Promise<void> } };
async function pinClock(page: BrowserPage) {
  await (page as unknown as PageClock).clock.install({ time: h.clock.now() });
}

/** Uncaught page errors per page (diagnostics only: synthetic data). */
const pageErrors = new WeakMap<object, string[]>();
async function signIn(who: Credentials, propertyId?: string) {
  const r = await j.signIn(who, propertyId);
  openContexts.push(r.context);
  const list: string[] = [];
  pageErrors.set(r.page, list);
  (r.page as unknown as { on(e: 'pageerror', f: (err: Error) => void): void }).on('pageerror', (err) =>
    list.push(`${err.message} ${String(err.stack ?? '').slice(0, 600)}`),
  );
  (r.page as unknown as { on(e: 'response', f: (res: { status(): number; url(): string }) => void): void }).on(
    'response',
    (res) => {
      if (res.status() >= 400) list.push(`${res.status()} ${new URL(res.url()).pathname}`);
    },
  );
  return r;
}

/** j.waitForText, naming what the screen showed when the text never came (synthetic data only). */
async function see(page: BrowserPage, text: string) {
  try {
    await j.waitForText(page, text);
  } catch {
    const dir = process.env.S10_SHOTS;
    if (dir)
      await (page as unknown as { screenshot(o: { path: string; fullPage: boolean }): Promise<unknown> }).screenshot({
        path: `${dir}/fail-${Date.now()}.png`,
        fullPage: true,
      });
    const html = await page.evaluate<string>('document.body.innerHTML.length + " " + location.href');
    throw new Error(
      `[${html}] ` +
        `"${text}" not on ${page.url()}: ${(await j.bodyText(page)).slice(0, 1500)} | errors: ${(pageErrors.get(page) ?? []).join(' || ')}`,
    );
  }
}

async function axe(page: BrowserPage, label: string) {
  blocking.push(...(await j.axeHere(page, label)));
}

async function atWidth(page: BrowserPage, width: (typeof WIDTHS)[number]) {
  await page.setViewportSize({ width: width.width, height: width.height });
}

/** Keyboard only: Tab until the control with this accessible text has focus, then Enter (or Space for a box). */
async function tabTo(page: BrowserPage, text: string | RegExp, key: 'Enter' | 'Space' = 'Enter') {
  await page.bringToFront();
  for (let i = 0; i < 160; i++) {
    await page.keyboard.press('Tab');
    const focused = await page.evaluate<string>(
      `(() => { const el = document.activeElement; if (!el) return ''; const own = el.getAttribute('aria-label') || el.textContent || ''; const label = el.closest('label'); return (own.trim() || (label ? label.textContent || '' : '')).trim(); })()`,
    );
    if (typeof text === 'string' ? focused === text : text.test(focused)) {
      await page.keyboard.press(key);
      return;
    }
  }
  throw new Error(`not reached by Tab: ${String(text)}`);
}

/** Click, or at 1280 px do it with the keyboard only. */
async function act(page: BrowserPage, width: (typeof WIDTHS)[number], name: string | RegExp) {
  if (width.width === 1280) await tabTo(page, name);
  else await page.getByRole('button', { name, exact: typeof name === 'string' }).click();
}

/** BKG-01: the consumer picks a day and one slot on the booking screen (the server's availability). */
async function pickSlot(page: BrowserPage, day: string, startsAt: string) {
  await page.getByLabel(j.m('book.day')).fill(day);
  await j.waitIdle(page);
  const box = page.getByRole('checkbox', { name: new RegExp(`^${hhmm(startsAt)}–`) });
  await box.waitFor({ state: 'visible', timeout: 30_000 });
  return box;
}

/** Whether the slot's box on screen is disabled and what its row says (Taken, places left). */
async function slotRow(page: BrowserPage, startsAt: string) {
  return page.evaluate<{ disabled: boolean; text: string } | null>(
    `(() => { const t = ${JSON.stringify(hhmm(startsAt) + '–')}; for (const l of document.querySelectorAll('label')) { if ((l.textContent || '').trim().startsWith(t)) { const i = l.querySelector('input'); return { disabled: !!(i && i.disabled), text: (l.textContent || '').trim() }; } } return null; })()`,
  );
}

const statusOf = async (bookingId: string) =>
  (await sql<{ status: string }>(h, `SELECT status FROM bookings.booking WHERE id = $1`, [bookingId]))[0]?.status;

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
  C = seed.clubId;
  j = await startJourney({
    h,
    seed,
    ...ports,
    webEnv: { NEXT_PUBLIC_FAKE_CHECKOUT_URL: `${apiOrigin}/dev/fake-checkout` },
  });
  const all = await h.get(`/properties/${G}/units`, j.adminToken, { limit: 200 });
  for (const u of all.body.items as Array<{ id: string; code: string }>) units[u.code] = u.id;
  tenantAdmin = await invite('TENANT_ADMIN', 'Slice Ten Admin');
  manager = await invite('PROPERTY_MANAGER', 'Slice Ten Manager');
  second = await member(G, 'Slice Ten Second Resident', 'B-106');
  debtor = await member(G, 'Slice Ten Debtor Resident', 'B-107');
  clubMember = await member(C, 'Slice Ten Club Member', null);
  clubFiller = await member(C, 'Slice Ten Club Filler', null);
  platformEmail = address('s10.platform');
  await seedPlatformAdmin(h, platformEmail);
  hall = await amenityNamed(G, 'Party Hall');
  pool = await amenityNamed(C, 'Club Pool');
  // I7 slice 3 (OQ-342): the notifier writes notice requests into the bookings outbox; R25 M1: the real intake decides them.
  decided = decidedNotices(h);
  notifier = new BookingNotifier({
    uow: new PgBookingsUnitOfWork({ pool: h.built.pool, kek: KEK, ids, clock: h.clock }),
  });
}, 1_500_000);

afterAll(async () => {
  h?.clock.reset();
  await j?.close();
  await h?.close();
});

describe('E2E-06 / E2E-08 seed (OQ-207): the demo seed carries the paid Party Hall and the free shared Club Pool', () => {
  it('E2E-06 / OQ-207: Green Meadows Party Hall is per slot 1,500.00 with the seeded 18 per cent charge head, a 5,000.00 deposit and staff approval; E2E-08: Meadows Club keeps the free shared Club Pool (capacity 30)', async () => {
    const party = (await h.get(`/properties/${G}/amenities/${hall}`, j.adminToken)).body;
    expect(party.amenity).toMatchObject({ name: 'Party Hall', mode: 'exclusive', approvalMode: 'staff_approval' });
    const club = (await h.get(`/properties/${C}/amenities/${pool}`, j.adminToken)).body;
    expect(club.amenity).toMatchObject({ name: 'Club Pool', mode: 'shared', capacity: 30 });
    const tok = await tokenOf(j.resident, G);
    const slot = await freeSlotBetween(G, hall, 30, 24 * 9, tok);
    const q = await quote(tok, G, {
      amenityId: hall,
      startsAt: [slot.startsAt],
      headCount: 1,
      unitId: j.resident.unitId,
    });
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    expect(q.body).toMatchObject({
      requiresPayment: true,
      fee: '150000',
      tax: '27000',
      deposit: '500000',
      total: '677000',
    });
    const ctok = await tokenOf(clubMember, C);
    const pslot = await freeSlotBetween(C, pool, 30, 24 * 9, ctok);
    const free = await quote(ctok, C, { amenityId: pool, startsAt: [pslot.startsAt], headCount: 1 });
    expect(free.status, JSON.stringify(free.body)).toBe(200);
    expect(free.body).toMatchObject({ requiresPayment: false, total: '0' });
  });
});

describe('E2E-06 paid amenity booking', () => {
  let settingsBefore: { reminderOffsetsHours: number[]; version: number };
  /** The reminder 84 hours before the start lets the journey receive a reminder and still cancel 3 days ahead. */
  const EARLY = 84;

  beforeAll(async () => {
    const tok = await tokenOf(tenantAdmin, G);
    settingsBefore = (await h.get(`/properties/${G}/booking-settings`, tok)).body;
    const patched = await h.req('patch', `/properties/${G}/booking-settings`, {
      token: tok,
      body: {
        version: settingsBefore.version,
        reminderOffsetsHours: [...new Set([EARLY, ...settingsBefore.reminderOffsetsHours])],
      },
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  });

  afterAll(async () => {
    h.clock.reset();
    const tok = await tokenOf(tenantAdmin, G);
    const now = (await h.get(`/properties/${G}/booking-settings`, tok)).body;
    const restored = await h.req('patch', `/properties/${G}/booking-settings`, {
      token: tok,
      body: { version: now.version, reminderOffsetsHours: settingsBefore.reminderOffsetsHours },
    });
    // Fix F17 (ct m3): the restore itself is checked.
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
  });

  /** BKG-10 (fix F17, arch suggestion): the booking's reminders are scheduled at the property's offsets (the defaults and EARLY). */
  async function expectRemindersScheduled(bookingId: string) {
    const rows = await sql<{ offset_hours: number }>(
      h,
      `SELECT offset_hours FROM bookings.booking_reminder WHERE booking_id = $1 ORDER BY offset_hours`,
      [bookingId],
    );
    expect(settingsBefore.reminderOffsetsHours).toEqual(expect.arrayContaining([24, 2]));
    expect(rows.map((r) => r.offset_hours)).toEqual(
      [...new Set([EARLY, ...settingsBefore.reminderOffsetsHours])].sort((a, b) => a - b),
    );
  }

  for (const width of WIDTHS) {
    it(`E2E-06 browser ${width.label}: the resident books the Party Hall with fee and deposit, pays within the hold through the fake gateway's verified webhook, staff approve, the resident gets the confirmation and a reminder (simulated clock), a second resident sees the slot unavailable, and cancelling 3 days ahead refunds per policy as account credit shown on the statement`, async () => {
      h.clock.reset();
      const rtok = await tokenOf(j.resident, G);
      const slot = await freeSlotBetween(G, hall, EARLY + 1, EARLY + 24, rtok);
      const day = istDay(new Date(slot.startsAt));
      // The unit's account may not exist yet (it is opened by its first financial event).
      const advanceBefore = (await accountOf(h, G, j.resident.unitId))?.advance ?? '0';
      const saga = sagaConsumers(h);
      const refunds = refundConsumers(h);

      // BKG-02 / API-04: the quote shows the server's fee, tax, deposit and total.
      const { page } = await signIn(j.resident);
      await atWidth(page, width);
      await page.goto(`${j.webOrigin}/app/book/${hall}`);
      await j.waitIdle(page);
      await axe(page, `E2E-06 ${width.label} book`);
      await (await pickSlot(page, day, slot.startsAt)).check();
      await page.getByRole('button', { name: j.m('book.getQuote'), exact: true }).click();
      await see(page, j.m('quote.total'));
      const body = await j.bodyText(page);
      for (const minor of ['150000', '27000', '500000', '677000']) expect(body).toContain(j.money(minor, 'INR'));
      await axe(page, `E2E-06 ${width.label} quote`);
      await page.getByLabel(j.m('book.acceptTerms')).check();
      await act(page, width, j.m('paid.bookAndPay'));
      await page.waitForURL(/\/app\/my-bookings\/[0-9a-f-]{36}$/);
      const bookingId = page.url().split('/').pop()!;
      await j.waitIdle(page);
      // BKG-04: the hold's time left, from the server's hold expiry.
      await see(page, j.m('paid.payTitle'));
      expect(await page.evaluate<string>(`document.querySelector('[role=timer]')?.textContent ?? ''`)).toMatch(
        /\d+:\d{2}/,
      );
      await axe(page, `E2E-06 ${width.label} my booking held`);
      expect(await statusOf(bookingId)).toBe('held');

      // PAY-01 / OQ-218: hosted checkout (the fake step) within the hold; the webhook, not the browser, makes it paid.
      await act(page, width, j.m('paid.payNow'));
      await page.waitForURL(/\/dev\/fake-checkout\/order_[A-Za-z0-9]+\?/);
      await j.waitIdle(page);
      expect(await j.bodyText(page)).toContain(j.money('677000', 'INR'));
      await axe(page, `E2E-06 ${width.label} fake checkout`);
      if (width.width === 1280) await tabTo(page, /^Pay /);
      else await page.getByRole('button', { name: /^Pay / }).click();
      await page.waitForURL(new RegExp(`/app/my-bookings/${bookingId}/payments/[0-9a-f-]{36}/return$`));
      await j.waitIdle(page);
      await see(page, j.m('payments.return.outcome.paid'));
      await axe(page, `E2E-06 ${width.label} booking return`);
      const delivery = h.fakeCheckout!.deliveries.filter((d) => d.eventId).at(-1)!;
      expect(delivery.deferred).toBe(false);

      // ADR-0006: the saga decides (staff approval amenity: pending approval); the return page shows the server's answer.
      await saga.drain();
      expect(await statusOf(bookingId)).toBe('pending_approval');
      await page.getByRole('button', { name: j.m('payments.return.checkAgain'), exact: true }).click();
      await see(page, j.m('paid.return.pending_approval'));
      await axe(page, `E2E-06 ${width.label} booking return decided`);

      // BKG-05: staff approve on the booking screen (with the refund note of a paid booking).
      const staff = await signIn(manager);
      await atWidth(staff.page, width);
      await staff.page.goto(`${j.webOrigin}/app/bookings/${bookingId}`);
      await j.waitIdle(staff.page);
      await see(staff.page, j.m('paid.rejectRefundNote'));
      await axe(staff.page, `E2E-06 ${width.label} staff booking`);
      await act(staff.page, width, j.m('bookings.action.approve'));
      await see(staff.page, j.fmt(j.m('bookings.actionDone'), { action: j.m('bookings.action.approve') }));
      expect(await statusOf(bookingId)).toBe('confirmed');
      await saga.drain();
      await expectRemindersScheduled(bookingId);

      // BKG-10: the confirmation (approved) notice, then a reminder at its time on the simulated clock.
      await deliverBookingNotices(bookingId);
      const mine = () => notices.filter((n) => n.bookingId === bookingId && n.memberId === j.resident.memberId);
      expect(mine().map((n) => n.templateKey)).toContain('booking.approved');
      // I7 slice 9 (I7.md Journeys, A15 add-only): the approval notice went through the real pipeline: queued, sent by the fake
      // email provider, and listed with its rendered title in the resident's in-app centre.
      await expectNoticeDelivered(h, {
        tenantId: seed.tenantId,
        memberId: j.resident.memberId,
        templateKey: 'booking.approved',
        dataKey: 'bookingId',
        id: bookingId,
        token: await tokenOf(j.resident, G),
      });
      const remindAt = new Date(Date.parse(slot.startsAt) - EARLY * HOUR + 60_000);
      expect((await dispatchReminders(remindAt)).outcome.sent).toBeGreaterThan(0);
      await deliverBookingNotices(bookingId);
      expect(mine().map((n) => n.templateKey)).toContain('booking.reminder');

      // The clock moves past the reminder; the start is still more than 3 days ahead.
      h.clock.setAt(new Date(Date.parse(slot.startsAt) - (EARLY - 1) * HOUR));
      expect(Date.parse(slot.startsAt) - h.clock.now().getTime()).toBeGreaterThanOrEqual(3 * DAY);

      // BR-BKG-01: a second resident sees the slot as unavailable.
      const other = await signIn(second);
      await pinClock(other.page);
      await atWidth(other.page, width);
      await other.page.goto(`${j.webOrigin}/app/book/${hall}`);
      await j.waitIdle(other.page);
      await pickSlot(other.page, day, slot.startsAt);
      const row = await slotRow(other.page, slot.startsAt);
      expect(row).toMatchObject({ disabled: true });
      expect(row!.text).toContain(j.m('availability.taken'));
      await axe(other.page, `E2E-06 ${width.label} second resident`);

      // BR-BKG-05 / OQ-56: cancelling 3 days ahead: the server's preview, then the refund as account credit.
      const again = await signIn(j.resident);
      await pinClock(again.page);
      await atWidth(again.page, width);
      await again.page.goto(`${j.webOrigin}/app/my-bookings/${bookingId}`);
      await j.waitIdle(again.page);
      await see(again.page, j.m('paid.cancelTitle'));
      await axe(again.page, `E2E-06 ${width.label} my booking confirmed`);
      await act(again.page, width, j.m('myBookings.cancel'));
      await see(again.page, j.fmt(j.m('paid.preview.refund'), { amount: j.money('677000', 'INR'), percent: 100 }));
      await axe(again.page, `E2E-06 ${width.label} cancellation preview`);
      await act(again.page, width, j.m('myBookings.cancelNow'));
      await see(again.page, j.fmt(j.m('myBookings.refundIs'), { amount: j.money('677000', 'INR') }));
      expect(await statusOf(bookingId)).toBe('cancelled');
      await saga.drain();
      await refunds.deliverRefunds();
      await refunds.deliverCredited();
      const account = (await accountOf(h, G, j.resident.unitId))!;
      expect(BigInt(account.advance) - BigInt(advanceBefore)).toBe(677000n);
      const [credited] = await sql<{ n: string }>(
        h,
        `SELECT count(*)::text AS n FROM receivables.ledger_entry WHERE account_id = $1 AND entry_type = 'booking_refund'`,
        [account.id],
      );
      expect(Number(credited!.n)).toBeGreaterThan(0);

      // BIL-13: the statement shows the booking refund (the range ends on the property day of the injected clock).
      await again.page.goto(`${j.webOrigin}/app/my-billing/accounts/${account.id}`);
      await j.waitIdle(again.page);
      await again.page.getByLabel(j.m('billing.statement.to')).fill(istDay(h.clock.now()));
      await again.page.getByRole('button', { name: j.m('billing.statement.show'), exact: true }).click();
      await see(again.page, j.m('billing.statement.entryType.booking_refund'));
      // Fix F17 (ct m4): the refund's own row: the property day of the injected clock, the entry type and 6,770.00.
      const rows = await again.page.evaluate<string[][]>(
        `[...document.querySelectorAll('tbody tr')].map((r) => [...r.querySelectorAll('td')].map((c) => (c.textContent || '').trim()))`,
      );
      const refundRow = rows.find(
        (r) => r[0] === istDay(h.clock.now()) && r[1] === j.m('billing.statement.entryType.booking_refund'),
      );
      expect(refundRow, JSON.stringify(rows)).toBeDefined();
      // The screen's row has no advance column (OQ-310 proposal): the statement it was drawn from carries, on that day's
      // booking_refund line, the 6,770.00 credit as an advance and nothing on the balance (the row's delta shows 0.00).
      expect(refundRow![2]).toContain(j.money('0', 'INR'));
      const statement = await h.get(`/me/accounts/${account.id}/statement`, await tokenOf(j.resident, G), {
        propertyId: G,
        from: istDay(h.clock.now()),
        to: istDay(h.clock.now()),
      });
      expect(statement.status, JSON.stringify(statement.body)).toBe(200);
      const refundLine = (
        statement.body.lines as Array<{
          businessDate: string;
          entryType: string;
          refId: string;
          advanceDeltaMinor: number;
        }>
      ).filter((l) => l.businessDate === istDay(h.clock.now()) && l.entryType === 'booking_refund');
      expect(refundLine.map((l) => l.advanceDeltaMinor)).toContain(677000);
      expect(j.money('677000', 'INR')).toContain('6,770.00');
      await axe(again.page, `E2E-06 ${width.label} statement`);
      await expectMoneyIdentities(h, seed.tenantId, `E2E-06 ${width.label}`);
      expect(blocking).toEqual([]);
      for (const p of [page, staff.page, other.page, again.page]) await p.context().close();
      h.clock.reset();
    });
  }

  it('E2E-06 API: hold, order and the signed webhook within the hold, staff approval, the confirmation and reminder notices, the slot taken for a second resident, and the cancellation 3 days ahead refunded per policy as account credit', async () => {
    h.clock.reset();
    const rtok = await tokenOf(j.resident, G);
    const slot = await freeSlotBetween(G, hall, EARLY + 1, EARLY + 24, rtok);
    const saga = sagaConsumers(h);
    const refunds = refundConsumers(h);
    const before = (await accountOf(h, G, j.resident.unitId)) ?? { advance: '0' };
    const { q, res } = await quoteAndBook(
      rtok,
      G,
      { amenityId: hall, startsAt: [slot.startsAt], headCount: 1, unitId: j.resident.unitId },
      { paymentOption: 'online' },
    );
    expect([res.status, res.body.status], JSON.stringify(res.body)).toEqual([201, 'held']);
    expect(q.body.total).toBe('677000');
    const id = res.body.id as string;
    // R37 / OQ-308: no money has arrived yet: the member's and the staff read say pending.
    expect(await decisionOf(id, rtok)).toEqual({ mine: 'pending', staff: 'pending' });
    const order = await h.req('post', `/properties/${G}/bookings/${id}/payment-order`, {
      token: rtok,
      body: {},
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(order.status, JSON.stringify(order.body)).toBe(201);
    expect(order.body.checkoutTimeoutSeconds).toBeGreaterThan(0);
    await captureOrder(order.body.checkout.orderId);
    await saga.drain();
    expect(await statusOf(id)).toBe('pending_approval');
    // R37: the arrival went to approval: placed (the read says no amount).
    expect(await decisionOf(id, rtok)).toEqual({ mine: 'placed', staff: 'placed' });
    const atok = await tokenOf(tenantAdmin, G);
    const approved = await h.post(`/properties/${G}/bookings/${id}/approve`, atok, {
      version: (await staffBooking(id)).version,
    });
    expect([approved.status, approved.body.status]).toEqual([200, 'confirmed']);
    await saga.drain();
    await expectRemindersScheduled(id);
    await deliverBookingNotices(id);
    await dispatchReminders(new Date(Date.parse(slot.startsAt) - EARLY * HOUR + 60_000));
    await deliverBookingNotices(id);
    const keys = notices.filter((n) => n.bookingId === id).map((n) => n.templateKey);
    expect(keys).toEqual(expect.arrayContaining(['booking.approved', 'booking.reminder']));
    h.clock.setAt(new Date(Date.parse(slot.startsAt) - (EARLY - 1) * HOUR));
    const stok = await tokenOf(second, G);
    const seen = (await slotsOn(G, hall, istDay(new Date(slot.startsAt)), stok)).find(
      (s) => s.startsAt === slot.startsAt,
    );
    expect(seen?.state).toBe('taken');
    // The terms of the amenity are the same for every slot: the first quote's hash (a quote of a taken slot is refused).
    const taken = await book(stok, G, {
      amenityId: hall,
      startsAt: [slot.startsAt],
      headCount: 1,
      unitId: second.unitId,
      acceptedTermsHash: q.body.termsHash,
      paymentOption: 'online',
    });
    expect([taken.status, taken.body.error?.code]).toEqual([409, 'BOOKING_SLOT_TAKEN']);
    const rtok2 = await tokenOf(j.resident, G);
    const preview = await h.get(`/properties/${G}/bookings/${id}/cancellation-preview`, rtok2);
    expect(preview.body).toMatchObject({ basis: 'tier', percent: 100, total: '677000' });
    const cancelled = await h.req('post', `/properties/${G}/bookings/${id}/cancel`, {
      token: rtok2,
      body: { version: (await staffBooking(id)).version },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect([cancelled.status, cancelled.body.refund], JSON.stringify(cancelled.body)).toEqual([200, '677000']);
    await refunds.deliverRefunds();
    const after = (await accountOf(h, G, j.resident.unitId))!;
    expect(BigInt(after.advance) - BigInt(before.advance)).toBe(677000n);
    await expectMoneyIdentities(h, seed.tenantId, 'E2E-06 API');
    h.clock.reset();
  });
});

describe('E2E-08 club without units', () => {
  for (const width of WIDTHS) {
    it(`E2E-08 browser ${width.label}: Meadows Club invoices a member directly, takes the payment through hosted checkout, and the member books a shared pool slot up to capacity and no further`, async () => {
      h.clock.reset();
      const atok = await tokenOf(tenantAdmin, C);
      const inv = await postInvoice(h, atok, C, { target: { memberId: clubMember.memberId }, lines: [LINE] });
      expect(inv.status, JSON.stringify(inv.body)).toBe(201);
      const invoiceId = inv.body.id as string;
      const totalMinor = String(inv.body.totalMinor);

      const { page } = await signIn(clubMember, C);
      await atWidth(page, width);
      await page.goto(`${j.webOrigin}/app/my-billing/invoices/${invoiceId}`);
      await j.waitIdle(page);
      await see(page, j.m('payments.pay.title'));
      await axe(page, `E2E-08 ${width.label} member invoice`);
      await act(page, width, j.m('payments.pay.submit'));
      await page.waitForURL(/\/dev\/fake-checkout\/order_[A-Za-z0-9]+\?/);
      await j.waitIdle(page);
      expect(await j.bodyText(page)).toContain(j.money(totalMinor, 'INR'));
      await axe(page, `E2E-08 ${width.label} fake checkout`);
      if (width.width === 1280) await tabTo(page, /^Pay /);
      else await page.getByRole('button', { name: /^Pay / }).click();
      await page.waitForURL(/\/app\/my-billing\/payments\/[0-9a-f-]{36}\/return$/);
      await j.waitIdle(page);
      await see(page, j.m('payments.return.outcome.paid'));
      await axe(page, `E2E-08 ${width.label} payment return`);
      expect((await h.get(`/properties/${C}/invoices/${invoiceId}`, atok)).body.status).toBe('paid');

      // BR-BKG-02: staff fill the slot to two places short of capacity for other members; the member takes the last two.
      const slot = await freeSlotBetween(C, pool, 26 + 3 * WIDTHS.indexOf(width), 24 * 8, atok);
      expect(slot.remainingCapacity).toBe(30);
      const filler = clubFiller.memberId;
      const filled = await quoteAndBook(atok, C, {
        amenityId: pool,
        startsAt: [slot.startsAt],
        headCount: 28,
        memberId: filler,
      });
      expect(filled.res.status, JSON.stringify(filled.res.body)).toBe(201);

      await page.goto(`${j.webOrigin}/app/book/${pool}`);
      await j.waitIdle(page);
      const day = istDay(new Date(slot.startsAt));
      await pickSlot(page, day, slot.startsAt);
      expect((await slotRow(page, slot.startsAt))!.text).toContain(j.fmt(j.m('book.remaining'), { count: 2 }));
      await axe(page, `E2E-08 ${width.label} pool`);
      await page.getByLabel(j.m('book.headCount')).fill('2');
      await (await pickSlot(page, day, slot.startsAt)).check();
      await page.getByRole('button', { name: j.m('book.getQuote'), exact: true }).click();
      await see(page, j.m('quote.total'));
      await page.getByLabel(j.m('book.acceptTerms')).check();
      await act(page, width, j.m('book.submit'));
      await see(page, j.fmt(j.m('book.booked'), { status: j.m('booking.status.confirmed') }));
      await axe(page, `E2E-08 ${width.label} booked`);

      // No further: the slot is full on screen and a further place is refused by the server.
      await page.reload();
      await j.waitIdle(page);
      await pickSlot(page, day, slot.startsAt);
      const row = await slotRow(page, slot.startsAt);
      expect(row).toMatchObject({ disabled: true });
      expect(row!.text).toContain(j.m('availability.taken'));
      const ctok = await tokenOf(clubMember, C);
      // A quote of a full slot is refused; the amenity's terms hash is the one quoted for the filler.
      const more = await book(ctok, C, {
        amenityId: pool,
        startsAt: [slot.startsAt],
        headCount: 1,
        acceptedTermsHash: filled.q.body.termsHash,
      });
      expect([more.status, more.body.error?.code]).toEqual([422, 'CAPACITY_EXCEEDED']);
      expect(blocking).toEqual([]);
      await page.context().close();
    });
  }

  it('E2E-08 API: the club invoices a member (no unit), the signed webhook marks it paid, and the member books the shared pool up to capacity and no further', async () => {
    h.clock.reset();
    const atok = await tokenOf(tenantAdmin, C);
    const ctok = await tokenOf(clubMember, C);
    const inv = await postInvoice(h, atok, C, { target: { memberId: clubMember.memberId }, lines: [LINE] });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    const pay = await h.req('post', `/me/invoices/${inv.body.id}/pay`, {
      token: ctok,
      body: {},
      query: { propertyId: C },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);
    await captureOrder(pay.body.checkout.orderId);
    expect((await h.get(`/properties/${C}/invoices/${inv.body.id}`, atok)).body.status).toBe('paid');
    const slot = await freeSlotBetween(C, pool, 40, 24 * 8, atok);
    // Fix F17 (ct m3): the slot starts empty, so "up to capacity" is the full 30.
    expect(slot.remainingCapacity).toBe(30);
    const filler = clubFiller.memberId;
    const filled = await quoteAndBook(atok, C, {
      amenityId: pool,
      startsAt: [slot.startsAt],
      headCount: 29,
      memberId: filler,
    });
    expect(filled.res.status).toBe(201);
    const last = await quoteAndBook(ctok, C, { amenityId: pool, startsAt: [slot.startsAt], headCount: 1 });
    expect([last.res.status, last.res.body.status]).toEqual([201, 'confirmed']);
    const over = await book(ctok, C, {
      amenityId: pool,
      startsAt: [slot.startsAt],
      headCount: 1,
      acceptedTermsHash: last.q.body.termsHash,
    });
    expect([over.status, over.body.error?.code]).toEqual([422, 'CAPACITY_EXCEEDED']);
    await expectMoneyIdentities(h, seed.tenantId, 'E2E-08 API');
  });
});

describe('BR-BKG-03 late payment after the hold lapsed', () => {
  for (const width of WIDTHS) {
    it(`BR-BKG-03 browser ${width.label}: a payment captured after the hold lapsed and the slot was taken confirms nothing; the money stays as account credit, shown to the resident`, async () => {
      h.clock.reset();
      const rtok = await tokenOf(j.resident, G);
      const slot = await freeSlotBetween(G, hall, 24 * 5, 24 * 9, rtok);
      const day = istDay(new Date(slot.startsAt));
      const before = (await accountOf(h, G, j.resident.unitId)) ?? { advance: '0' };
      const saga = sagaConsumers(h);
      const { page } = await signIn(j.resident);
      await pinClock(page);
      await atWidth(page, width);
      await page.goto(`${j.webOrigin}/app/book/${hall}`);
      await j.waitIdle(page);
      await (await pickSlot(page, day, slot.startsAt)).check();
      await page.getByRole('button', { name: j.m('book.getQuote'), exact: true }).click();
      await see(page, j.m('quote.total'));
      await page.getByLabel(j.m('book.acceptTerms')).check();
      await act(page, width, j.m('paid.bookAndPay'));
      await page.waitForURL(/\/app\/my-bookings\/[0-9a-f-]{36}$/);
      const bookingId = page.url().split('/').pop()!;
      await j.waitIdle(page);
      await act(page, width, j.m('paid.payNow'));
      await page.waitForURL(/\/dev\/fake-checkout\/order_[A-Za-z0-9]+\?/);
      await j.waitIdle(page);

      // The hold lapses while the resident is at checkout; a second resident holds the same slot.
      const settings = (await h.get(`/properties/${G}/booking-settings`, await tokenOf(tenantAdmin, G))).body;
      h.clock.advanceMs((settings.holdMinutes + 1) * 60_000);
      await (page as unknown as PageClock).clock.fastForward((settings.holdMinutes + 1) * 60_000);
      const stok = await tokenOf(second, G);
      const taken = await quoteAndBook(
        stok,
        G,
        { amenityId: hall, startsAt: [slot.startsAt], headCount: 1, unitId: second.unitId },
        { paymentOption: 'online' },
      );
      expect([taken.res.status, taken.res.body.status], JSON.stringify(taken.res.body)).toEqual([201, 'held']);
      expect(await statusOf(bookingId)).toBe('expired');

      if (width.width === 1280) await tabTo(page, /^Pay /);
      else await page.getByRole('button', { name: /^Pay / }).click();
      await page.waitForURL(new RegExp(`/app/my-bookings/${bookingId}/payments/[0-9a-f-]{36}/return$`));
      await j.waitIdle(page);
      await saga.drain();
      await page.getByRole('button', { name: j.m('payments.return.checkAgain'), exact: true }).click();
      // R37 / OQ-308 (fix F5): the money was not placed: definite credit, not "lapsed".
      await see(page, j.m('paid.return.credit'));
      await see(page, j.m('paid.return.credit.help'));
      await axe(page, `BR-BKG-03 ${width.label} return lapsed`);
      expect(await statusOf(bookingId)).toBe('expired');
      const [decision] = await sql<{ outcome: string }>(
        h,
        `SELECT outcome FROM bookings.booking_payment WHERE booking_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [bookingId],
      );
      expect(decision!.outcome).toBe('unplaced');
      // R37 / OQ-308: both reads say the money was not placed (no amount on the read).
      expect(await decisionOf(bookingId, await tokenOf(j.resident, G))).toEqual({
        mine: 'unplaced',
        staff: 'unplaced',
      });
      const after = (await accountOf(h, G, j.resident.unitId))!;
      expect(BigInt(after.advance) - BigInt(before.advance)).toBe(677000n);

      // The credit on the resident's accounts page (the server's figure).
      await page.goto(`${j.webOrigin}/app/my-billing`);
      await j.waitIdle(page);
      await see(page, j.money(after.advance, 'INR'));
      await axe(page, `BR-BKG-03 ${width.label} my billing`);
      await page.goto(`${j.webOrigin}/app/my-bookings/${bookingId}`);
      await j.waitIdle(page);
      await see(page, j.m('paid.expiredCredit'));
      await axe(page, `BR-BKG-03 ${width.label} my booking expired`);
      await expectMoneyIdentities(h, seed.tenantId, `BR-BKG-03 ${width.label}`);
      expect(blocking).toEqual([]);
      // The second resident's hold is let go so the slot is free again.
      const cancel = await h.req('post', `/properties/${G}/bookings/${taken.res.body.id}/cancel`, {
        token: await tokenOf(second, G),
        body: { version: taken.res.body.version },
        headers: { 'Idempotency-Key': newKey(h) },
      });
      expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
      await page.context().close();
      h.clock.reset();
    });
  }
});

describe('BKG-12 deposit release', () => {
  /** A confirmed Party Hall booking of the resident, paid online through the fake gateway's signed webhook and approved. */
  async function confirmedPaid(fromH: number) {
    const rtok = await tokenOf(j.resident, G);
    const slot = await freeSlotBetween(G, hall, fromH, fromH + 48, rtok);
    const { res } = await quoteAndBook(
      rtok,
      G,
      { amenityId: hall, startsAt: [slot.startsAt], headCount: 1, unitId: j.resident.unitId },
      { paymentOption: 'online' },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const id = res.body.id as string;
    const order = await h.req('post', `/properties/${G}/bookings/${id}/payment-order`, {
      token: rtok,
      body: {},
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(order.status, JSON.stringify(order.body)).toBe(201);
    await captureOrder(order.body.checkout.orderId);
    const saga = sagaConsumers(h);
    await saga.drain();
    if ((await statusOf(id)) === 'pending_approval') {
      const approved = await h.post(`/properties/${G}/bookings/${id}/approve`, await tokenOf(tenantAdmin, G), {
        version: (await staffBooking(id)).version,
      });
      expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    }
    await saga.drain();
    expect(await statusOf(id)).toBe('confirmed');
    return { id, slot };
  }

  for (const width of WIDTHS) {
    it(`BKG-12 browser ${width.label}: with bkg.deposit_release on, the manager releases part of the deposit with a reason after the booking; the member sees the credit and never the reason; with it off, the sweep releases in full`, async () => {
      h.clock.reset();
      const base = 24 * (2 + 3 * WIDTHS.indexOf(width));
      const decided = await confirmedPaid(base);
      const swept = await confirmedPaid(base + 49);
      const deposits = depositConsumers(h);
      const reason = `Broken chair replaced ${width.label}`;
      // Fix F17 (arch m9): the flag's own value is restored whatever happens.
      const original = await flagValue('bkg.deposit_release');
      try {
        await setFlag('bkg.deposit_release', true);
        h.clock.setAt(new Date(Date.parse(decided.slot.endsAt) + HOUR));
        const staff = await signIn(manager);
        await pinClock(staff.page);
        await atWidth(staff.page, width);
        await staff.page.goto(`${j.webOrigin}/app/bookings/${decided.id}`);
        await j.waitIdle(staff.page);
        await see(staff.page, j.m('depositRelease.title'));
        // Fix F17 (ct m5): after the end on the injected clock the decision is open (no "after the end" line).
        expect(await j.bodyText(staff.page)).not.toContain(j.m('depositRelease.afterEnd'));
        await axe(staff.page, `BKG-12 ${width.label} staff deposit`);
        await staff.page.getByLabel(j.m('depositRelease.kind.part')).check();
        await staff.page.getByLabel(j.m('depositRelease.amount')).fill('3000.00');
        await staff.page.getByLabel(j.m('depositRelease.reasonField')).fill(reason);
        await act(staff.page, width, j.m('depositRelease.submit'));
        await see(staff.page, j.m('depositRelease.done'));
        await axe(staff.page, `BKG-12 ${width.label} staff deposit decided`);
        expect((await staffBooking(decided.id)).depositRelease).toMatchObject({
          state: 'partially_released',
          released: '300000',
          deducted: '200000',
          reason,
        });
        await deposits.deliverReleases();
        await deposits.deliverNotices();

        const member = await signIn(j.resident);
        await pinClock(member.page);
        await atWidth(member.page, width);
        await member.page.goto(`${j.webOrigin}/app/my-bookings/${decided.id}`);
        await j.waitIdle(member.page);
        await see(
          member.page,
          j.fmt(j.m('paid.deposit.partially_released'), {
            released: j.money('300000', 'INR'),
            deducted: j.money('200000', 'INR'),
          }),
        );
        expect(await j.bodyText(member.page)).not.toContain(reason);
        await axe(member.page, `BKG-12 ${width.label} member deposit`);
        const own = await h.get(`/me/bookings/${decided.id}`, await tokenOf(j.resident, G), { propertyId: G });
        expect(JSON.stringify(own.body)).not.toContain(reason);
        // R38 / OQ-309: the mode is on the staff read only.
        expect('mode' in own.body.depositRelease).toBe(false);
        expect((await staffBooking(decided.id)).depositRelease.mode).toBe('manual');

        // Flag off: the sweep releases the other deposit in full once its booking ended.
        await setFlag('bkg.deposit_release', false);
        // R38: with the flag off the staff read says the system releases the deposit.
        expect((await staffBooking(swept.id)).depositRelease).toMatchObject({ state: 'held', mode: 'automatic' });
        // R38 / OQ-309 (fix F6): the staff screen says up front that the system releases it (no decision form).
        await staff.page.goto(`${j.webOrigin}/app/bookings/${swept.id}`);
        await j.waitIdle(staff.page);
        await see(staff.page, j.m('depositRelease.automatic'));
        expect(await j.bodyText(staff.page)).not.toContain(j.m('depositRelease.submit'));
        await axe(staff.page, `BKG-12 ${width.label} staff deposit automatic`);
        const sweepAt = new Date(Date.parse(swept.slot.endsAt) + DAY);
        h.clock.setAt(sweepAt);
        await deposits.sweep(seed.tenantId, sweepAt, async () => false);
        await deposits.deliverReleases();
        await deposits.deliverNotices();
        expect((await staffBooking(swept.id)).depositRelease).toMatchObject({ state: 'released', released: '500000' });
        const later = await signIn(j.resident);
        await pinClock(later.page);
        await atWidth(later.page, width);
        await later.page.goto(`${j.webOrigin}/app/my-bookings/${swept.id}`);
        await j.waitIdle(later.page);
        await see(later.page, j.fmt(j.m('paid.deposit.released'), { released: j.money('500000', 'INR') }));
        await axe(later.page, `BKG-12 ${width.label} member swept deposit`);
        await expectMoneyIdentities(h, seed.tenantId, `BKG-12 ${width.label}`);
        expect(blocking).toEqual([]);
        for (const p of [staff.page, member.page, later.page]) await p.context().close();
      } finally {
        await setFlag('bkg.deposit_release', original);
      }
      h.clock.reset();
    });
  }
});

describe('BR-BKG-06 defaulter block and staff override', () => {
  let blockHall: string;
  let due: string;
  let invoiceNumber: string;
  let invoiceTotal: string;
  const N = 1;

  beforeAll(async () => {
    h.clock.reset();
    const atok = await tokenOf(tenantAdmin, G);
    const res = await h.post(`/properties/${G}/amenities`, atok, {
      name: 'Slice Ten Games Room',
      category: 'Hall',
      mode: 'exclusive',
      eligibility: { blockDefaulters: true, defaulterDays: N },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    blockHall = res.body.id as string;
    const ALL_DAY = Array.from({ length: 7 }, (_, i) => ({ weekday: i + 1, opens: '00:00', closes: '24:00' }));
    const scheduled = await putAmenityWrite(h, `/properties/${G}/amenities/${blockHall}/schedule`, atok, {
      windows: ALL_DAY,
    });
    expect(scheduled.status, JSON.stringify(scheduled.body)).toBe(200);
    const inv = await postInvoice(h, atok, G, unitBody(debtor.unitId));
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    due = inv.body.dueDate as string;
    invoiceNumber = String(inv.body.number);
    invoiceTotal = String(inv.body.totalMinor);
  });

  afterAll(() => h.clock.reset());

  for (const width of WIDTHS) {
    it(`BR-BKG-06 browser ${width.label}: a resident more than N days overdue is refused with the days only; staff book over the block with a reason`, async () => {
      // 09:00 IST on the second day after the due date: 2 days overdue (more than N = 1).
      h.clock.setAt(new Date(Date.parse(`${plusDays(due, N + 1)}T03:30:00Z`) + WIDTHS.indexOf(width) * HOUR));
      const dtok = await tokenOf(debtor, G);
      const slot = await freeSlotBetween(G, blockHall, 30 + 2 * WIDTHS.indexOf(width), 24 * 4, dtok);
      const day = istDay(new Date(slot.startsAt));
      const q = await quote(dtok, G, {
        amenityId: blockHall,
        startsAt: [slot.startsAt],
        headCount: 1,
        unitId: debtor.unitId,
      });
      expect(q.body.defaulter).toMatchObject({ blocked: true, reason: 'overdue' });
      const days = q.body.defaulter.daysOverdue as number;

      const { page } = await signIn(debtor);
      await pinClock(page);
      await atWidth(page, width);
      await page.goto(`${j.webOrigin}/app/book/${blockHall}`);
      await j.waitIdle(page);
      await (await pickSlot(page, day, slot.startsAt)).check();
      await page.getByRole('button', { name: j.m('book.getQuote'), exact: true }).click();
      await see(page, j.fmt(j.m('quote.defaulterBlocked'), { days }));
      const text = await j.bodyText(page);
      // Fix F17 (ct m2): the days only: no invoice number and no amount of the debt.
      expect(invoiceNumber).toMatch(/\S/);
      expect(text).not.toContain(invoiceNumber);
      expect(text).not.toContain(j.money('118000', 'INR'));
      expect(text).not.toContain(j.money(invoiceTotal, 'INR'));
      // The browser's Book is refused while blocked: accepting the terms leaves it disabled.
      await page.getByLabel(j.m('book.acceptTerms')).check();
      expect(
        await page.evaluate<boolean>(
          `[...document.querySelectorAll('button[type=submit]')].some((b) => (b.textContent || '').trim() === ${JSON.stringify(j.m('book.submit'))} && b.disabled)`,
        ),
      ).toBe(true);
      await axe(page, `BR-BKG-06 ${width.label} refused`);
      const refused = await book(dtok, G, {
        amenityId: blockHall,
        startsAt: [slot.startsAt],
        headCount: 1,
        unitId: debtor.unitId,
        acceptedTermsHash: q.body.termsHash,
      });
      expect([refused.status, refused.body.error?.code]).toEqual([422, 'BOOKING_DEFAULTER_BLOCKED']);
      expect(refused.body.error.details).toEqual([{ field: 'reason', code: 'account_overdue', daysOverdue: days }]);

      // BR-BKG-06: staff book on the resident's behalf over the block, naming a reason.
      const reason = `Dues promised at the desk ${width.label}`;
      const staff = await signIn(manager);
      await pinClock(staff.page);
      await atWidth(staff.page, width);
      await staff.page.goto(`${j.webOrigin}/app/bookings/new`);
      await j.waitIdle(staff.page);
      await staff.page.getByLabel(j.m('staffBook.unit')).selectOption({ value: debtor.unitId });
      await j.waitIdle(staff.page);
      await staff.page.getByLabel(j.m('staffBook.member')).selectOption({ value: debtor.memberId });
      await staff.page.getByLabel(j.m('bookings.amenity')).selectOption({ value: blockHall });
      await j.waitIdle(staff.page);
      await (await pickSlot(staff.page, day, slot.startsAt)).check();
      await staff.page.getByRole('button', { name: j.m('book.getQuote'), exact: true }).click();
      await see(staff.page, j.fmt(j.m('quote.defaulterBlocked'), { days }));
      await axe(staff.page, `BR-BKG-06 ${width.label} staff quote`);
      await staff.page.getByLabel(j.m('staffBook.overrideReason')).fill(reason);
      await staff.page.getByLabel(j.m('staffBook.acceptTerms')).check();
      await act(staff.page, width, j.m('staffBook.submit'));
      await see(staff.page, j.fmt(j.m('staffBook.booked'), { status: j.m('booking.status.confirmed') }));
      await axe(staff.page, `BR-BKG-06 ${width.label} staff booked`);
      const [made] = await sql<{ id: string; r: string | null }>(
        h,
        `SELECT id, defaulter_override_reason AS r FROM bookings.booking
          WHERE amenity_id = $1 AND starts_at = $2::timestamptz AND status = 'confirmed'`,
        [blockHall, slot.startsAt],
      );
      expect(made!.r).toBe(reason);
      expect(blocking).toEqual([]);
      for (const p of [page, staff.page]) await p.context().close();
      h.clock.reset();
    });
  }
});

/** A held Party Hall booking of the resident (online) and its payment order; ids only. */
async function heldWithOrder(orderBody: object = {}) {
  const rtok = await tokenOf(j.resident, G);
  const slot = await freeSlotBetween(G, hall, 24 * 10, 24 * 14, rtok);
  const { res } = await quoteAndBook(
    rtok,
    G,
    { amenityId: hall, startsAt: [slot.startsAt], headCount: 1, unitId: j.resident.unitId },
    { paymentOption: 'online' },
  );
  expect([res.status, res.body.status], JSON.stringify(res.body)).toEqual([201, 'held']);
  const order = await h.req('post', `/properties/${G}/bookings/${res.body.id}/payment-order`, {
    token: rtok,
    body: orderBody,
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(order.status, JSON.stringify(order.body)).toBe(201);
  return { id: res.body.id as string, slot, order: order.body };
}

/** The resident lets a held booking go (the slot is free again for later journeys). */
async function letGo(bookingId: string) {
  const cancel = await h.req('post', `/properties/${G}/bookings/${bookingId}/cancel`, {
    token: await tokenOf(j.resident, G),
    body: { version: (await staffBooking(bookingId)).version },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
}

describe('PAY-03 / BKG-04 Razorpay Standard Checkout branch of a booking order (fix F2)', () => {
  it("PAY-03 / BKG-04 browser 1280x800 (fix F2, arch M2): Standard Checkout (stubbed script) returns its ids, the server verifies them, and the page goes on to the booking return page, which shows the saga's answer", async () => {
    h.clock.reset();
    const saga = sagaConsumers(h);
    const { id, order } = await heldWithOrder();
    // The gateway captured the payment (no webhook): the browser's checkout ids are all the server is given.
    const paid = await h.fakeCheckout!.complete(order.checkout.orderId, 'captured');
    const { page, context } = await signIn(j.resident);
    await atWidth(page, WIDTHS[1]);
    // Razorpay's script is replaced by a stub that answers the success handler with the gateway's ids (synthetic only).
    const stub = `window.Razorpay = function (o) { this.o = o; };
      window.Razorpay.prototype.on = function () {};
      window.Razorpay.prototype.open = function () {
        var o = this.o;
        setTimeout(function () {
          o.handler({ razorpay_payment_id: ${JSON.stringify(paid.gatewayPaymentId)}, razorpay_order_id: o.order_id,
            razorpay_signature: ${JSON.stringify(paid.checkoutSignature)} });
        }, 50);
      };`;
    await context.route(/^https:\/\/checkout\.razorpay\.com\/v1\/checkout\.js/, (route) =>
      route.fulfill({ status: 200, contentType: 'application/javascript', body: stub }),
    );
    const fragment = new URLSearchParams({
      key_id: order.checkout.keyId,
      order_id: order.checkout.orderId,
      timeout: String(order.checkoutTimeoutSeconds),
      booking_id: id,
    }).toString();
    await page.goto(`${j.webOrigin}/app/my-billing/payments/${order.paymentId}/checkout#${fragment}`);
    await page.waitForURL(new RegExp(`/app/my-bookings/${id}/payments/${order.paymentId}/return$`), {
      timeout: 60_000,
    });
    await j.waitIdle(page);
    await see(page, j.m('payments.return.outcome.paid'));
    await axe(page, 'F2 1280 booking return after Standard Checkout');
    await saga.drain();
    expect(await statusOf(id)).toBe('pending_approval');
    await page.getByRole('button', { name: j.m('payments.return.checkAgain'), exact: true }).click();
    await see(page, j.m('paid.return.pending_approval'));
    expect(await decisionOf(id, await tokenOf(j.resident, G))).toEqual({ mine: 'placed', staff: 'placed' });
    await expectMoneyIdentities(h, seed.tenantId, 'F2 Standard Checkout');
    await letGo(id);
    expect(blocking).toEqual([]);
  });
});

describe('PAY-09 / OQ-306 the payer picks the method a booking quote requires (fix F3)', () => {
  let flagBefore: boolean;
  let feesBefore: { version: number; rules: Record<string, unknown> };
  const FEES = () => `/properties/${G}/payment-settings/convenience-fees`;

  beforeAll(async () => {
    flagBefore = await flagValue('pay.convenience_fee');
    await setFlag('pay.convenience_fee', true);
    const tok = await tokenOf(tenantAdmin, G);
    feesBefore = (await h.get(FEES(), tok)).body;
    const set = await h.patch(FEES(), tok, {
      version: feesBefore.version,
      rules: { card: { bearer: 'payer', fixedMinor: 0, percentBp: 200 } },
    });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
  });

  afterAll(async () => {
    // Fix F17: the fee rules and the flag go back to what they were; each restore is checked.
    try {
      const tok = await tokenOf(tenantAdmin, G);
      const now = (await h.get(FEES(), tok)).body;
      const restored = await h.patch(FEES(), tok, { version: now.version, rules: feesBefore.rules });
      expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    } finally {
      await setFlag('pay.convenience_fee', flagBefore);
    }
  });

  for (const width of WIDTHS) {
    it(`PAY-09 / OQ-306 browser ${width.label} (fix F3, arch M3): the quote requires a method, the payer must pick one, and the order carries that method and exactly its quoted fee (the checkout asks for the quoted payable)`, async () => {
      h.clock.reset();
      const rtok = await tokenOf(j.resident, G);
      const slot = await freeSlotBetween(G, hall, 24 * 10, 24 * 14, rtok);
      const day = istDay(new Date(slot.startsAt));
      const q = await quote(rtok, G, {
        amenityId: hall,
        startsAt: [slot.startsAt],
        headCount: 1,
        unitId: j.resident.unitId,
      });
      expect(q.status, JSON.stringify(q.body)).toBe(200);
      expect(q.body.convenienceFees.methodRequired).toBe(true);
      const card = (q.body.convenienceFees.methods as Array<Record<string, string>>).find((m) => m.method === 'card')!;
      expect(card).toMatchObject({ bearer: 'payer', convenienceFee: '13540', amountPayable: '690540' });

      const { page } = await signIn(j.resident);
      await atWidth(page, width);
      await page.goto(`${j.webOrigin}/app/book/${hall}`);
      await j.waitIdle(page);
      await (await pickSlot(page, day, slot.startsAt)).check();
      await page.getByRole('button', { name: j.m('book.getQuote'), exact: true }).click();
      await see(page, j.m('paid.payMethod'));
      await axe(page, `F3 ${width.label} quote with methods`);
      await page.getByLabel(j.m('book.acceptTerms')).check();
      // No method chosen: the screen asks for one and sends nothing.
      await act(page, width, j.m('paid.bookAndPay'));
      await see(page, j.m('paid.methodRequired'));
      expect(page.url()).toContain(`/app/book/${hall}`);
      const label = j.fmt(j.m('paid.payMethodOption'), {
        method: j.m('quote.method.card'),
        payable: j.money('690540', 'INR'),
        fee: j.money('13540', 'INR'),
      });
      await page.getByLabel(label).check();
      await act(page, width, j.m('paid.bookAndPay'));
      await page.waitForURL(/\/app\/my-bookings\/[0-9a-f-]{36}\?method=card&fee=13540$/);
      const bookingId = new URL(page.url()).pathname.split('/').pop()!;
      await j.waitIdle(page);
      await see(
        page,
        j.fmt(j.m('paid.payMethodLine'), { method: j.m('quote.method.card'), fee: j.money('13540', 'INR') }),
      );
      await axe(page, `F3 ${width.label} held with method`);
      await act(page, width, j.m('paid.payNow'));
      await page.waitForURL(/\/dev\/fake-checkout\/order_[A-Za-z0-9]+\?/);
      await j.waitIdle(page);
      expect(await j.bodyText(page)).toContain(j.money('690540', 'INR'));
      const orderId = new URL(page.url()).pathname.split('/').pop()!;
      expect(h.fakeCheckout!.order(orderId)).toMatchObject({ amountMinor: 690540n });
      await letGo(bookingId);
      expect(blocking).toEqual([]);
    });
  }
});
