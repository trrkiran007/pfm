import { randomBytes } from 'node:crypto';
import { BookingNotifier } from '@propsquare/application-bookings';
import { CallbackProcessor, type AnnouncementFanOut } from '@propsquare/application-communications';
import { DuesReminderDuePayloadSchema } from '@propsquare/contracts';
import { PgBookingsUnitOfWork } from '@propsquare/infrastructure-bookings';
import { PgCommunicationsDeliveryUnitOfWork } from '@propsquare/infrastructure-communications';
import { signTouchbaze } from '@propsquare/infrastructure-communications/test-kit';
import { UuidV7Generator } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedDemo, type DemoSeed } from '../scripts/seed-core';
import {
  WIDTHS,
  pickPorts,
  startJourney,
  type BrowserPage,
  type Credentials,
  type Journey,
} from './support/browser-journey';
import { communicationsPipeline } from './support/e2e-communications';
import { receiptWorker, type ReceiptWorker } from './support/e2e-receipts';
import { drainInvoiceNotices } from './support/e2e-worker';
import { startHarness, TEST_PASSWORD, type Harness } from './support/harness';
import { LINE, newKey, postInvoice, sql, unitBody } from './support/receivables-s2';
import { acceptInviteRaw, login, switchTo } from './support/world';

/**
 * The I7 communications journey (I7 slice 9; I7.md "Journeys"; COM-01, COM-03, COM-04, COM-06, COM-07, COM-15, BR-COM-02,
 * BR-COM-03, BR-COM-06). The E2E-02 harness: a throwaway PostgreSQL, the migrations and the demo seed, the API on a free port
 * (fake gateway, a synthetic Touchbaze webhook secret) and the production build of the web app driven in Chromium at 360 and
 * 1280 px. The worker's steps are driven from the outboxes as the worker drives them: the invoice and booking notifiers, the
 * receipt renderer and notifier, the real Communications intake and dispatch to the fake email and WhatsApp providers
 * (e2e-communications.ts), the announcement fan-out, the provider-callback processor and the dues reminder scheduler on the
 * injected clock. Users are made here with generated passwords (never printed); every mobile is outside the Indian mobile range.
 *
 * With `com.quiet_hours` off (the default) nothing is held; one short check turns it on for the tenant and sees the quiet-hours
 * fields on the settings screen, then restores it. Axe runs on every communications route at both widths (serious or critical
 * fails) and the main screens are reached by Tab with a visible focus.
 */

const ids = new UuidV7Generator();
const KEK = Buffer.alloc(32, 7);
const HOUR = 3_600_000;
// R29 m6: at least 32 bytes; synthetic, made in the run.
const SECRET = `synthetic-tb-webhook-secret-${randomBytes(12).toString('hex')}`;
/** A mobile outside the Indian mobile range (+91 then 0), as the seed's. */
const RESIDENT_MOBILE = '+910009000001';
const INVITE_MOBILE = '+910009000002';
const monitor = { count: () => undefined, alert: () => undefined };

let h: Harness;
let seed: DemoSeed;
let j: Journey;
let G: string;
let admin: Credentials;
let receipts: ReceiptWorker;
let pipeline: ReturnType<typeof communicationsPipeline>;
let notifier: BookingNotifier;
const blocking: Array<Record<string, unknown>> = [];
const state: {
  invoiceId?: string;
  waMessageId?: string;
  receiptId?: string;
  bookingId?: string;
  announcementId?: string;
  invitationId?: string;
} = {};

const address = (prefix: string) => `${prefix}.${randomBytes(4).toString('hex')}@example.test`;
const istDay = (at: Date) => new Date(at.getTime() + 330 * 60_000).toISOString().slice(0, 10);
const plusDays = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const deps = () => ({ pool: h.built.pool, kek: KEK, ids, clock: h.clock });

/** OQ-242: a token at the current injected clock, cached while the clock stays within ten minutes of its issue. */
const tokens = new Map<string, { token: string; at: number }>();
async function tokenOf(who: Credentials, propertyId = G): Promise<string> {
  const key = `${who.email}|${propertyId}`;
  const now = h.clock.now().getTime();
  const cached = tokens.get(key);
  if (cached && now >= cached.at && now - cached.at < 10 * 60_000) return cached.token;
  const signed = await login(h, who.email, who.password);
  const token = await switchTo(h, signed.accessToken, { tenantId: seed.tenantId, propertyId });
  tokens.set(key, { token, at: now });
  return token;
}

async function axe(page: BrowserPage, label: string) {
  blocking.push(...(await j.axeHere(page, label)));
}

/** Every external message and in-app item of one notice of the journey resident: status and status history (codes only). */
async function trail(templateKey: string, dataKey: string, id: string) {
  const recipient = `member:${j.resident.memberId}`;
  const external = await sql<{
    id: string;
    channel: string;
    status: string;
    not_before: Date | null;
    history: string[];
  }>(
    h,
    `SELECT m.id, m.channel, m.status, m.not_before,
            coalesce((SELECT array_agg(e.to_status ORDER BY e.at, e.id) FROM communications.message_event e
                       WHERE e.message_id = m.id), '{}') AS history
       FROM communications.message m JOIN communications.notification n ON n.id = m.notification_id
      WHERE m.tenant_id = $1 AND m.template_key = $2 AND n.data->>$3 = $4 AND n.recipient_key = $5
      ORDER BY m.channel`,
    [seed.tenantId, templateKey, dataKey, id, recipient],
  );
  const [inApp] = await sql<{ n: number }>(
    h,
    `SELECT count(*)::int AS n FROM communications.in_app_item i JOIN communications.notification n ON n.id = i.notification_id
      WHERE i.tenant_id = $1 AND i.template_key = $2 AND n.data->>$3 = $4 AND n.recipient_key = $5`,
    [seed.tenantId, templateKey, dataKey, id, recipient],
  );
  const decisions = await sql<{ decisions: unknown }>(
    h,
    `SELECT n.decisions FROM communications.notification n
      WHERE n.tenant_id = $1 AND n.template_key = $2 AND n.data->>$3 = $4 AND n.recipient_key = $5`,
    [seed.tenantId, templateKey, dataKey, id, recipient],
  );
  return { external, inApp: inApp!.n, decisions: decisions.map((d) => d.decisions) };
}

/** The notice reached the resident by email, WhatsApp and in-app: queued, then sent through the fake providers; none held. */
function expectEveryChannel(t: Awaited<ReturnType<typeof trail>>, label: string) {
  expect(
    t.external.map((m) => m.channel),
    `${label}: ${JSON.stringify(t.decisions)}`,
  ).toEqual(['email', 'whatsapp']);
  for (const m of t.external) {
    expect(['sent', 'delivered', 'read'], `${label} ${m.channel}`).toContain(m.status);
    expect(m.history, `${label} ${m.channel}`).toContain('sent');
    // CT O1: queued first, then sent.
    expect(m.history.indexOf('queued'), `${label} ${m.channel}: queued`).toBe(0);
    expect(m.history.indexOf('sent'), `${label} ${m.channel}: sent after queued`).toBeGreaterThan(0);
    // R64 M2: the property's quiet hours cover now (beforeAll) and the flag reader is bound; with com.quiet_hours off, no hold.
    expect(m.not_before, `${label} ${m.channel}: com.quiet_hours off holds nothing`).toBeNull();
  }
  expect(t.inApp, `${label} in-app`).toBe(1);
}

/** PAY-03: the resident's online payment of one invoice: the order, the capture at the fake gateway and its signed webhook. */
async function payOnline(invoiceId: string): Promise<string> {
  const token = await tokenOf(j.resident);
  const order = await h.req('post', `/me/invoices/${invoiceId}/pay`, {
    token,
    body: {},
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect([200, 201], JSON.stringify(order.body)).toContain(order.status);
  const c = await h.fakeCheckout!.complete(order.body.checkout.orderId as string, 'captured');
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
  return order.body.paymentId as string;
}

async function newInvoice(): Promise<{ id: string; dueDate: string }> {
  const res = await postInvoice(h, j.adminToken, G, unitBody(j.resident.unitId, [LINE]));
  if (res.status !== 201) throw new Error(`invoice: ${res.status} ${JSON.stringify(res.body)}`);
  await drainInvoiceNotices(h, G);
  return { id: res.body.id as string, dueDate: res.body.dueDate as string };
}

/** ADR-0018 / COM-15: a signed Touchbaze status for a sent WhatsApp message, then the worker's callback processor. */
const callbacksSeen = new Set<string>();
async function touchbaze(providerMessageId: string, status: 'delivered' | 'read') {
  const body = JSON.stringify({ id: ids.next(), messageId: providerMessageId, status });
  const res = await h
    .req('post', '/webhooks/messaging/touchbaze', {
      headers: { 'content-type': 'application/json', 'x-touchbaze-signature': signTouchbaze(SECRET, body) },
    })
    .send(body);
  expect([res.status, res.body]).toEqual([200, { received: 1 }]);
  const processor = new CallbackProcessor({
    uow: new PgCommunicationsDeliveryUnitOfWork(deps()),
    ids,
    clock: h.clock,
    monitor,
  });
  const rows = await sql<{ id: string; property_id: string | null; payload: { callbackId: string } }>(
    h,
    `SELECT id, property_id, payload FROM communications.outbox_event
      WHERE tenant_id = $1 AND type = 'communications.provider-callback.received.v1' ORDER BY occurred_at, id`,
    [seed.tenantId],
  );
  for (const r of rows) {
    if (callbacksSeen.has(r.id)) continue;
    callbacksSeen.add(r.id);
    const out = await processor.process({
      eventId: r.id,
      tenantId: seed.tenantId,
      propertyId: r.property_id,
      callbackId: r.payload.callbackId,
    });
    expect(out.outcome).toBe('applied');
  }
}

/** BKG-10: the booking notices the worker requests from the bookings outbox, then intake and dispatch. */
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
  await pipeline.run(seed.tenantId);
}

/** COM-04: the worker's fan-out of one announcement (R64 M2: composed as apps/worker composes it, in the pipeline support). */
function fanOut(): AnnouncementFanOut {
  return pipeline.announcementFanOut;
}

/** COM-03: the worker's dues reminder tick for the tenant at the injected clock, then intake of each due event and dispatch. */
const dueSeen = new Set<string>();
async function reminderTick() {
  // R64 M2: the worker's scheduler, composed in the pipeline support.
  const scheduler = pipeline.reminders;
  await scheduler.runTenant(seed.tenantId);
  const rows = await sql<{ id: string; property_id: string; payload: unknown }>(
    h,
    `SELECT id, property_id, payload FROM communications.outbox_event
      WHERE tenant_id = $1 AND type = 'communications.dues-reminder.due.v1' ORDER BY occurred_at, id`,
    [seed.tenantId],
  );
  for (const r of rows) {
    if (dueSeen.has(r.id)) continue;
    dueSeen.add(r.id);
    const payload = DuesReminderDuePayloadSchema.parse(r.payload);
    await pipeline.intake.duesReminderDue({
      eventId: r.id,
      tenantId: seed.tenantId,
      propertyId: r.property_id,
      payload,
    });
  }
  await pipeline.run(seed.tenantId);
}

async function inviteStaff(role: 'TENANT_ADMIN', name: string): Promise<Credentials> {
  const email = address(`i7.${role.toLowerCase()}`);
  const invited = await h.post('/tenant/invitations', j.adminToken, { email, role });
  if (invited.status !== 201) throw new Error(`invite ${role}: ${invited.status}`);
  const accepted = await acceptInviteRaw(h, email, { password: TEST_PASSWORD, displayName: name });
  if (accepted.status !== 200) throw new Error(`accept ${role}: ${accepted.status}`);
  return { email, password: TEST_PASSWORD };
}

beforeAll(async () => {
  const ports = await pickPorts();
  h = await startHarness({
    listen: true,
    port: ports.apiPort,
    corsOrigins: [ports.webOrigin],
    minClientVersion: '0.0.0',
    fakeCheckout: { returnOrigins: [ports.webOrigin] },
    env: { TOUCHBAZE_WEBHOOK_SECRET: SECRET },
  });
  seed = await seedDemo({
    services: h.built.services,
    pool: h.built.pool,
    otp: h.otp,
    invites: h.invites,
    migrate: (text, params) => h.db.superPool.query(text, params),
  });
  G = seed.greenId;
  j = await startJourney({ h, seed, ...ports });
  admin = await inviteStaff('TENANT_ADMIN', 'Journey Communications Admin');
  receipts = receiptWorker(h, j.webOrigin);
  pipeline = communicationsPipeline(h);
  notifier = new BookingNotifier({ uow: new PgBookingsUnitOfWork(deps()) });
  // The resident's mobile (synthetic, outside the Indian range): what a WhatsApp notice is sent to once they consent.
  const member = await h.get(`/properties/${G}/members/${j.resident.memberId}`, j.adminToken);
  const patched = await h.patch(`/properties/${G}/members/${j.resident.memberId}`, j.adminToken, {
    mobile: RESIDENT_MOBILE,
    version: member.body.version,
  });
  if (patched.status !== 200) throw new Error(`member mobile: ${patched.status} ${JSON.stringify(patched.body)}`);
  // R64 M2: the property's quiet hours are on and their window covers the journey (now-1h to now+5h, property time), so a
  // notice decided while com.quiet_hours is off and is not held proves the flag gate, not an empty window. Fixture: the
  // settings screen only offers these fields with the flag on (COM-09, checked below).
  const local = (offsetH: number) => {
    const d = new Date(h.clock.now().getTime() + (5.5 + offsetH) * 3_600_000);
    return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  };
  const window = await h.db.superPool.query(
    `UPDATE communications.property_channel_setting
        SET quiet_hours_enabled = true, quiet_hours_start = $2, quiet_hours_end = $3 WHERE property_id = $1`,
    [G, local(-1), local(5)],
  );
  if (window.rowCount !== 1) throw new Error('the property channel setting row is missing');
  // OQ-396: a mobile staff invitation only an in-person share can deliver (the share screen and the list's delivery state).
  const invited = await h.post('/tenant/invitations', j.adminToken, {
    mobile: INVITE_MOBILE,
    role: 'ACCOUNTANT',
    propertyIds: [G],
  });
  if (invited.status !== 201) throw new Error(`mobile invitation: ${invited.status}`);
  state.invitationId = invited.body.id as string;
  // FIXTURE (R64 n4), not a product path: the harness's invitation sender delivers every invitation, while production has
  // no mobile channel for one (OQ-396) and records it as awaiting an in-person share. No API sets that state (the share
  // records shared_in_person), so the row is set here, by id, to the state production records.
  await h.db.superPool.query(
    `UPDATE identity.invitation SET delivery_status = 'awaiting_in_person', sent_at = NULL WHERE id = $1`,
    [state.invitationId],
  );
}, 1_500_000);

afterAll(async () => {
  h?.clock.reset();
  await j?.close();
  await h?.close();
});

describe('I7 journey COM-06: the resident sets their notices in the preferences screen', () => {
  it('COM-06 / BR-COM-06 browser 360x800: the resident agrees to WhatsApp, switches WhatsApp on for their notices and turns announcement email off; the server stored it', async () => {
    const token = await tokenOf(j.resident);
    const before = await h.get('/me/notification-preferences', token);
    expect(before.status).toBe(200);
    const entries = before.body.entries as Array<{ type: string; channel: string; enabled: boolean }>;
    expect(entries.some((e) => e.type === 'announcement' && e.channel === 'email')).toBe(true);
    const { page } = await j.signIn(j.resident);
    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto(`${j.webOrigin}/app/notification-preferences`);
    await j.waitIdle(page);
    await j.waitForText(page, j.m('comms.prefs.matrix'));
    await axe(page, '360 preferences');
    await page.getByLabel(j.m('comms.prefs.consent'), { exact: true }).check();
    const cell = (type: string, channel: string) =>
      page.getByLabel(
        j.fmt(j.m('comms.prefs.cell'), { type: j.m(`comms.type.${type}`), channel: j.m(`comms.channel.${channel}`) }),
        {
          exact: true,
        },
      );
    for (const e of entries.filter((x) => x.channel === 'whatsapp' && !x.enabled && x.type !== 'announcement'))
      await cell(e.type, 'whatsapp').check();
    await cell('announcement', 'email').click();
    await page.getByRole('button', { name: j.m('common.save'), exact: true }).click();
    await j.waitIdle(page);
    await j.waitForText(page, j.m('common.saved'));
    const after = await h.get('/me/notification-preferences', token);
    expect(after.body.whatsappConsent.granted).toBe(true);
    const stored = after.body.entries as Array<{ type: string; channel: string; enabled: boolean }>;
    expect(stored.find((e) => e.type === 'announcement' && e.channel === 'email')?.enabled).toBe(false);
    expect(stored.filter((e) => e.channel === 'whatsapp' && e.type !== 'announcement' && !e.enabled)).toEqual([]);
  }, 600_000);
});

describe('I7 journey COM-01 / COM-15: invoice, receipt and booking notices by email, WhatsApp and in-app', () => {
  it('COM-01 / COM-07 / COM-15: an invoice posted reaches the resident by email, WhatsApp and in-app; the fake provider reports the WhatsApp message delivered, then read', async () => {
    // R64 M2: the bound flag reader answers off for this tenant (the journeys' deps are the worker's wiring).
    expect(await pipeline.deps.quietHoursFlag!.isOn(seed.tenantId)).toBe(false);
    const inv = await newInvoice();
    state.invoiceId = inv.id;
    await pipeline.run(seed.tenantId);
    const t = await trail('receivables.invoice.issued', 'invoiceId', inv.id);
    expectEveryChannel(t, 'invoice issued');
    const wa = t.external.find((m) => m.channel === 'whatsapp')!;
    state.waMessageId = wa.id;
    const detail = await h.get(`/properties/${G}/messages/${wa.id}`, j.adminToken);
    expect(detail.status).toBe(200);
    expect(detail.body.maskedDestination).not.toContain(RESIDENT_MOBILE);
    await touchbaze(detail.body.providerMessageId as string, 'delivered');
    await touchbaze(detail.body.providerMessageId as string, 'read');
    const read = await h.get(`/properties/${G}/messages/${wa.id}`, j.adminToken);
    expect(read.body.status).toBe('read');
    expect((read.body.events as Array<{ toStatus: string }>).map((e) => e.toStatus)).toEqual(
      expect.arrayContaining(['sent', 'delivered', 'read']),
    );
  }, 600_000);

  it('COM-01 / PAY-03 / RCT-05: an online payment through the fake gateway issues the receipt, which reaches the resident by email (announcement email is off), WhatsApp and in-app', async () => {
    const paymentId = await payOnline(state.invoiceId!);
    const [receipt] = await sql<{ id: string }>(h, `SELECT id FROM receivables.receipt WHERE payment_id = $1`, [
      paymentId,
    ]);
    expect(receipt).toBeDefined();
    state.receiptId = receipt!.id;
    expect(await receipts.renderAll(G)).toContain('rendered');
    expect(await receipts.deliverAll(G)).toContain('sent');
    await pipeline.run(seed.tenantId);
    expectEveryChannel(await trail('receivables.receipt.issued', 'receiptId', receipt!.id), 'receipt issued');
  }, 600_000);

  it('COM-01 / BKG-10: a free Tennis Court booking is confirmed and the confirmation reaches the resident by email, WhatsApp and in-app', async () => {
    const token = await tokenOf(j.resident);
    const amenities = await h.get(`/properties/${G}/amenities`, j.adminToken, { limit: 100 });
    const court = (amenities.body.items as Array<{ id: string; name: string }>).find((a) => a.name === 'Tennis Court')!;
    let startsAt: string | null = null;
    for (let d = 0; d < 4 && !startsAt; d++) {
      const day = plusDays(istDay(h.clock.now()), d);
      const res = await h.get(`/properties/${G}/amenities/${court.id}/availability`, token, {
        from: day,
        to: plusDays(day, 1),
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const slot = (res.body.slots as Array<{ startsAt: string; state: string }>).find(
        (s) => s.state === 'free' && Date.parse(s.startsAt) - h.clock.now().getTime() > 2 * HOUR,
      );
      startsAt = slot?.startsAt ?? null;
    }
    expect(startsAt).not.toBeNull();
    const body = { amenityId: court.id, startsAt: [startsAt], headCount: 1, unitId: j.resident.unitId };
    const q = await h.req('post', `/properties/${G}/bookings/quote`, { token, body });
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    const booked = await h.req('post', `/properties/${G}/bookings`, {
      token,
      body: { ...body, acceptedTermsHash: q.body.termsHash },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    expect(booked.body.status).toBe('confirmed');
    state.bookingId = booked.body.id as string;
    await deliverBookingNotices(state.bookingId);
    expectEveryChannel(await trail('booking.confirmed', 'bookingId', state.bookingId), 'booking confirmed');
  }, 600_000);

  for (const width of WIDTHS) {
    it(`COM-01 browser ${width.label}: the bell shows the server's unread count; the centre lists the invoice, receipt and booking notices; ${width.width === 360 ? 'one is marked read' : 'all are marked read'}`, async () => {
      const token = await tokenOf(j.resident);
      const { page } = await j.signIn(j.resident);
      await page.setViewportSize({ width: width.width, height: width.height });
      await page.goto(`${j.webOrigin}/app/notifications`);
      await j.waitIdle(page);
      await j.waitForText(page, j.m('comms.centre.list'));
      await axe(page, `${width.label} notification centre`);
      const unread = (await h.get('/me/notifications/unread-count', token)).body.count as number;
      expect(unread).toBeGreaterThan(0);
      const bell = await page.evaluate<string>(`document.querySelector('a[href="/app/notifications"]').textContent`);
      expect(bell.replace(/\s+/g, ' ')).toBe(`${j.m('comms.bell.label')}${unread} ${j.m('comms.bell.unreadSuffix')}`);
      const items = (await h.get('/me/notifications', token, { limit: 50 })).body.items as Array<{
        templateKey: string;
        title: string | null;
      }>;
      const text = await j.bodyText(page);
      for (const key of ['receivables.invoice.issued', 'receivables.receipt.issued', 'booking.confirmed']) {
        const titles = items.filter((i) => i.templateKey === key).map((i) => i.title);
        expect(titles.length, key).toBeGreaterThan(0);
        for (const title of titles) {
          expect(title, key).not.toBeNull();
          expect(text, key).toContain(title!);
        }
      }
      if (width.width === 360) {
        await page
          .getByRole('button', { name: j.m('comms.centre.markRead'), exact: true })
          .first()
          .click();
        await j.waitIdle(page);
        await expect
          .poll(async () => (await h.get('/me/notifications/unread-count', token)).body.count)
          .toBe(unread - 1);
      } else {
        await page.getByRole('button', { name: j.m('comms.centre.markAll'), exact: true }).click();
        await j.waitIdle(page);
        await j.waitForText(page, j.fmt(j.m('comms.centre.markedAll'), { count: unread }));
        expect((await h.get('/me/notifications/unread-count', token)).body.count).toBe(0);
      }
    }, 600_000);
  }
});

describe('I7 journey COM-04: an announcement to one tower', () => {
  it('COM-04 browser 1280x800: the tenant admin composes an announcement to the resident’s tower, sees the server’s count, sends it; it reaches only that tower’s residents; the resident who turned announcement email off gets it in-app only', async () => {
    const tower = `Tower ${j.resident.unitCode.slice(0, 1)}`;
    const title = `Water tank cleaning ${randomBytes(3).toString('hex')}`;
    const { page } = await j.signIn(admin);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${j.webOrigin}/app/communications/announcements`);
    await j.waitIdle(page);
    await j.waitForText(page, j.m('comms.announcements.compose'));
    await axe(page, '1280 announcements');
    await page.getByLabel(j.m('comms.announcements.titleField'), { exact: true }).fill(title);
    await page
      .getByLabel(j.m('comms.announcements.bodyField'), { exact: true })
      .fill('The water tank is cleaned on Sunday morning.');
    await page.getByLabel(j.m('comms.audience.kind'), { exact: false }).selectOption({ value: 'structure_nodes' });
    await j.waitIdle(page);
    await page.getByRole('checkbox', { name: tower, exact: true }).check();
    await page.getByRole('button', { name: j.m('comms.announcements.saveDraft'), exact: true }).click();
    await page.waitForURL(/\/app\/communications\/announcements\/[0-9a-f-]{36}$/);
    await j.waitIdle(page);
    const id = page.url().split('/').pop()!;
    state.announcementId = id;
    await j.waitForText(page, j.m('comms.announcementStatus.draft'));
    // R64 M1: an unsaved edit disables Count and Send now (they act on the saved version) and says so; undoing it enables them.
    const bodyField = page.getByLabel(j.m('comms.announcements.bodyField'), { exact: true });
    const savedBody = await bodyField.inputValue();
    await bodyField.fill(`${savedBody} (edited)`);
    await j.waitForText(page, j.m('comms.announcements.unsaved'));
    expect(await page.getByRole('button', { name: j.m('comms.announcements.sendNow'), exact: true }).isDisabled()).toBe(
      true,
    );
    expect(await page.getByRole('button', { name: j.m('comms.announcements.count'), exact: true }).isDisabled()).toBe(
      true,
    );
    await bodyField.fill(savedBody);
    expect(await page.getByRole('button', { name: j.m('comms.announcements.sendNow'), exact: true }).isEnabled()).toBe(
      true,
    );
    expect(await j.bodyText(page)).not.toContain(j.m('comms.announcements.unsaved'));
    await page.getByRole('button', { name: j.m('comms.announcements.count'), exact: true }).click();
    await j.waitIdle(page);
    await page.waitForFunction(`document.body.innerText.match(/\\d+ recipients:/) !== null`);
    const shown = Number(/(\d+) recipients:/.exec(await j.bodyText(page))![1]);
    await axe(page, '1280 announcement draft');
    await page.getByRole('button', { name: j.m('comms.announcements.sendNow'), exact: true }).click();
    await j.waitIdle(page);
    const [trigger] = await sql<{ id: string }>(
      h,
      `SELECT id FROM communications.outbox_event WHERE type = 'communications.announcement.send-requested.v1' AND aggregate_id = $1`,
      [id],
    );
    expect(trigger).toBeDefined();
    const outcome = await fanOut().run({
      tenantId: seed.tenantId,
      propertyId: G,
      announcementId: id,
      eventId: trigger!.id,
    });
    expect(outcome.kind).toBe('sent');
    await pipeline.run(seed.tenantId);
    await page.reload();
    await j.waitIdle(page);
    await j.waitForText(page, j.m('comms.announcementStatus.sent'));
    await j.waitForText(page, j.fmt(j.m('comms.announcements.recipients'), { count: shown }));

    // Only the tower's residents: every recipient occupies a flat of that tower; nobody occupying only the other tower's flats.
    const recipients = await sql<{ member_id: string; in_tower: boolean }>(
      h,
      `SELECT r.member_id::text AS member_id,
              coalesce(bool_or(u.code LIKE $2 || '-%'), false) AS in_tower
         FROM communications.announcement_recipient r
         LEFT JOIN residency.occupancy o ON o.member_id = r.member_id
         LEFT JOIN property_registry.unit u ON u.id = o.unit_id
        WHERE r.announcement_id = $1
        GROUP BY r.member_id`,
      [id, j.resident.unitCode.slice(0, 1)],
    );
    expect(recipients.length).toBe(shown);
    expect(recipients.filter((r) => !r.in_tower)).toEqual([]);
    expect(recipients.map((r) => r.member_id)).toContain(j.resident.memberId);
    const other = j.resident.unitCode.startsWith('A') ? 'B-101' : 'A-101';
    const [otherOccupant] = await sql<{ member_id: string }>(
      h,
      `SELECT o.member_id::text AS member_id FROM residency.occupancy o JOIN property_registry.unit u ON u.id = o.unit_id
        WHERE u.property_id = $1 AND u.code = $2 LIMIT 1`,
      [G, other],
    );
    expect(otherOccupant).toBeDefined();
    expect(recipients.map((r) => r.member_id)).not.toContain(otherOccupant!.member_id);
    // BR-COM-02 / COM-06: the resident's own announcement: in-app, and no email (opted out); others in the tower got email.
    const mine = await sql<{ channel: string; status: string }>(
      h,
      `SELECT channel, status FROM communications.message
        WHERE tenant_id = $1 AND template_key = 'communications.announcement' AND recipient_id = $2 AND source_event_id LIKE '%' || $3 || '%'`,
      [seed.tenantId, j.resident.memberId, id],
    );
    expect(mine.filter((m) => m.channel === 'email' && m.status !== 'cancelled')).toEqual([]);
    const emails = await sql<{ status: string; failure_code: string | null; n: number }>(
      h,
      `SELECT status, failure_code, count(*)::int AS n FROM communications.message
        WHERE tenant_id = $1 AND template_key = 'communications.announcement' AND channel = 'email'
          AND source_event_id LIKE '%' || $2 || '%'
        GROUP BY status, failure_code`,
      [seed.tenantId, id],
    );
    expect(emails.find((e) => e.status === 'sent')?.n ?? 0, JSON.stringify(emails)).toBeGreaterThan(0);
    const [inApp] = await sql<{ n: number }>(
      h,
      `SELECT count(*)::int AS n FROM communications.in_app_item
        WHERE tenant_id = $1 AND template_key = 'communications.announcement' AND recipient_id = $2 AND source_event_id LIKE '%' || $3 || '%'`,
      [seed.tenantId, j.resident.memberId, id],
    );
    expect(inApp!.n).toBe(1);
    // The receipt still reached the resident by email (financial notices are not announcements).
    const receipt = await trail('receivables.receipt.issued', 'receiptId', state.receiptId!);
    expect(receipt.external.find((m) => m.channel === 'email')?.status).toBe('sent');
  }, 900_000);

  for (const width of WIDTHS) {
    it(`COM-04 browser ${width.label}: the resident reads the announcement in their announcements list and opens it`, async () => {
      const { page } = await j.signIn(j.resident);
      await page.setViewportSize({ width: width.width, height: width.height });
      await page.goto(`${j.webOrigin}/app/my-announcements`);
      await j.waitIdle(page);
      await j.waitForText(page, j.m('comms.myAnnouncements.list'));
      const token = await tokenOf(j.resident);
      const mine = await h.get(`/me/announcements/${state.announcementId}`, token);
      expect(mine.status).toBe(200);
      await j.waitForText(page, mine.body.title as string);
      await axe(page, `${width.label} my announcements`);
      await page
        .getByRole('link', { name: mine.body.title as string })
        .first()
        .click();
      await page.waitForURL(new RegExp(`/app/my-announcements/${state.announcementId}$`));
      await j.waitIdle(page);
      await j.waitForText(page, 'The water tank is cleaned on Sunday morning.');
      await axe(page, `${width.label} my announcement`);
    }, 600_000);
  }
});

describe('I7 journey COM-07: the delivery log', () => {
  for (const width of WIDTHS) {
    it(`COM-07 browser ${width.label}: the delivery log filtered to read WhatsApp messages lists the invoice message; its detail shows delivered and read in the status history`, async () => {
      const { page } = await j.signIn(admin);
      await page.setViewportSize({ width: width.width, height: width.height });
      await page.goto(`${j.webOrigin}/app/communications/messages`);
      await j.waitIdle(page);
      await j.waitForText(page, j.m('comms.messages.title'));
      await page.getByLabel(j.m('comms.messages.status'), { exact: false }).selectOption({ value: 'read' });
      await page.getByLabel(j.m('comms.messages.channel'), { exact: false }).selectOption({ value: 'whatsapp' });
      await page.getByRole('button', { name: j.m('comms.messages.apply'), exact: true }).click();
      await j.waitIdle(page);
      const link = `a[href="/app/communications/messages/${state.waMessageId}"]`;
      await page.waitForSelector(link);
      await axe(page, `${width.label} delivery log`);
      await page.goto(`${j.webOrigin}/app/communications/messages/${state.waMessageId}`);
      await j.waitIdle(page);
      await j.waitForText(page, j.m('comms.messages.history'));
      const text = await j.bodyText(page);
      for (const s of ['sent', 'delivered', 'read']) expect(text).toContain(j.m(`comms.messageStatus.${s}`));
      expect(text).not.toContain(RESIDENT_MOBILE);
      await axe(page, `${width.label} message detail`);
    }, 600_000);
  }
});

describe('I7 journey accessibility and keyboard: every communications screen at both widths', () => {
  const staffRoutes = () => [
    '/app/communications',
    '/app/communications/settings',
    '/app/communications/templates',
    '/app/communications/reminders',
    '/app/communications/announcements',
    `/app/communications/announcements/${state.announcementId}`,
    '/app/communications/messages',
    `/app/communications/messages/${state.waMessageId}`,
    '/app/communications/usage',
    `/app/units/${j.resident.unitId}/communications`,
    '/app/staff',
    `/app/staff/invitations/${state.invitationId}/share`,
  ];
  const consumerRoutes = () => [
    '/app/notifications',
    '/app/notification-preferences',
    '/app/my-announcements',
    `/app/my-announcements/${state.announcementId}`,
  ];
  for (const width of WIDTHS) {
    it(`I7 browser axe ${width.label}: every staff and consumer communications route has no serious or critical violation`, async () => {
      const staff = await j.signIn(admin);
      const resident = await j.signIn(j.resident);
      const a = await j.axeRoutes(staff.page, staffRoutes(), width);
      const b = await j.axeRoutes(resident.page, consumerRoutes(), width);
      expect([...a.blocking, ...b.blocking], JSON.stringify([...a.blocking, ...b.blocking], null, 2)).toEqual([]);
    }, 900_000);
  }

  it('I7 browser: no page visited by the journey had a serious or critical violation', () => {
    expect(blocking, JSON.stringify(blocking, null, 2)).toEqual([]);
  });

  it('OQ-396 browser: the staff list shows the mobile invitation awaiting an in-person share and links to the share screen', async () => {
    const { page } = await j.signIn(admin);
    await page.goto(`${j.webOrigin}/app/staff`);
    await j.waitIdle(page);
    // The list the screen reads (every page): the mobile invitation awaits an in-person share.
    let listed: { delivery?: string; status?: string } | undefined;
    for (let cursor: string | undefined, n = 0; n < 50 && !listed; n++) {
      const res = await h.get('/tenant/invitations', j.adminToken, { status: 'pending', limit: 200, cursor });
      listed = (res.body.items as Array<{ id: string; delivery?: string; status?: string }>).find(
        (x) => x.id === state.invitationId,
      );
      cursor = res.body.pageInfo?.nextCursor ?? undefined;
      if (!cursor) break;
    }
    expect({ delivery: listed?.delivery, status: listed?.status }).toEqual({
      delivery: 'awaiting_in_person',
      status: 'pending',
    });
    const link = `a[href="/app/staff/invitations/${state.invitationId}/share"]`;
    // The pending list is paged: "Show more" until the invitation is listed.
    for (let n = 0; n < 30 && !(await page.evaluate<boolean>(`document.querySelector('${link}') !== null`)); n++) {
      await page.getByRole('button', { name: j.m('comms.more'), exact: true }).click();
      await j.waitIdle(page);
    }
    await page.waitForSelector(link);
    expect(await j.bodyText(page)).toContain(j.m('comms.share.awaiting'));
    // R61 / R64 m4: the share screen reads the invitation by id; issuing a link records the share, so the screen and the
    // list then say shared, and a second link is offered only after a confirmation (it would kill the one handed over).
    await page.goto(`${j.webOrigin}/app/staff/invitations/${state.invitationId}/share`);
    await j.waitIdle(page);
    await page.getByRole('button', { name: j.m('comms.share.issue'), exact: true }).click();
    await j.waitIdle(page);
    await j.waitForText(page, j.m('comms.share.once'));
    expect(await page.getByLabel(j.m('comms.share.link'), { exact: true }).inputValue()).toMatch(/\/invite#token=/);
    await j.waitForText(page, j.m('comms.share.shared'));
    await page.reload();
    await j.waitIdle(page);
    await j.waitForText(page, j.m('comms.share.sharedHelp'));
    expect(await j.bodyText(page)).not.toContain(j.m('comms.share.reissueConfirm'));
    await page.getByRole('button', { name: j.m('comms.share.reissue'), exact: true }).click();
    await j.waitForText(page, j.m('comms.share.reissueWarning'));
    await page.getByRole('button', { name: j.m('comms.share.reissueCancel'), exact: true }).click();
    await j.waitForText(page, j.m('comms.share.sharedHelp'));
    const read = await h.get(`/tenant/invitations/${state.invitationId}`, j.adminToken, {});
    expect({ status: read.status, delivery: read.body.delivery }).toEqual({
      status: 200,
      delivery: 'shared_in_person',
    });
  }, 300_000);

  it('I7 browser keyboard: every control of the centre, preferences, announcements, delivery log and templates is reached by Tab with a visible focus', async () => {
    const staff = await j.signIn(admin);
    const resident = await j.signIn(j.resident);
    const screens: Array<{ name: string; page: BrowserPage; url: string }> = [
      { name: 'notification centre', page: resident.page, url: `${j.webOrigin}/app/notifications` },
      { name: 'preferences', page: resident.page, url: `${j.webOrigin}/app/notification-preferences` },
      { name: 'my announcements', page: resident.page, url: `${j.webOrigin}/app/my-announcements` },
      { name: 'announcements', page: staff.page, url: `${j.webOrigin}/app/communications/announcements` },
      { name: 'delivery log', page: staff.page, url: `${j.webOrigin}/app/communications/messages` },
      { name: 'reminders', page: staff.page, url: `${j.webOrigin}/app/communications/reminders` },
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

describe('I7 journey COM-09 (P1, Q-12): quiet hours on the settings screen only with the flag on', () => {
  it('COM-09 browser: with com.quiet_hours off the settings screen has no quiet-hours fields; turned on for the tenant it shows them (then restored)', async () => {
    const { page } = await j.signIn(admin);
    await page.goto(`${j.webOrigin}/app/communications/settings`);
    await j.waitIdle(page);
    await j.waitForText(page, j.m('comms.settings.title'));
    expect(await j.bodyText(page)).not.toContain(j.m('comms.settings.quietEnabled'));
    const flagId = ids.next();
    await h.db.superPool.query(
      `INSERT INTO tenancy.feature_flag (id, tenant_id, key, enabled) VALUES ($1, $2, 'com.quiet_hours', true)`,
      [flagId, seed.tenantId],
    );
    try {
      await page.reload();
      await j.waitIdle(page);
      await j.waitForText(page, j.m('comms.settings.quietEnabled'));
      await j.waitForText(page, j.m('comms.settings.quietStart'));
      blocking.push(...(await j.axeHere(page, '1280 settings with quiet hours')));
      // R64 M2 control: with the flag on, the same window holds an invoice notice's external messages (in-app at once), so the
      // "nothing held" checks above depend on the flag being off.
      expect(await pipeline.deps.quietHoursFlag!.isOn(seed.tenantId)).toBe(true);
      const held = await newInvoice();
      await pipeline.run(seed.tenantId);
      const t = await trail('receivables.invoice.issued', 'invoiceId', held.id);
      expect(t.external.map((m) => m.channel)).toEqual(['email', 'whatsapp']);
      for (const m of t.external) {
        expect(m.status, `held ${m.channel}`).toBe('queued');
        expect(m.not_before, `held ${m.channel}`).not.toBeNull();
      }
      expect(t.inApp).toBe(1);
    } finally {
      await h.db.superPool.query(`DELETE FROM tenancy.feature_flag WHERE id = $1`, [flagId]);
    }
  }, 300_000);
});

describe('I7 journey COM-03 / BR-COM-03: the dues reminder on the simulated clock', () => {
  it('COM-03 / BR-COM-03: on the stored schedule the reminder of an open invoice is sent at 10:00 property time; once the invoice is paid the next reminder is skipped', async () => {
    const inv = await newInvoice();
    // CT O2: a control invoice of the same due date stays open, so the skip below is the payment's doing.
    const control = await newInvoice();
    expect(control.dueDate).toBe(inv.dueDate);
    await pipeline.run(seed.tenantId);
    const offsets = [0, 3, 7, 15];
    const at = (k: number, utc = '04:31') => new Date(`${plusDays(inv.dueDate, k)}T${utc}:00.000Z`); // 10:01 Asia/Kolkata
    const i = offsets.findIndex(
      (k, n) => n < offsets.length - 1 && at(k, '04:00').getTime() > h.clock.now().getTime() + 5 * 60_000,
    );
    expect(i).toBeGreaterThanOrEqual(0);
    const [first, next] = [offsets[i]!, offsets[i + 1]!];
    const reminders = (invoiceId: string, k: number) =>
      sql<{ channel: string; status: string }>(
        h,
        `SELECT channel, status FROM communications.message WHERE tenant_id = $1 AND source_event_id = $2 ORDER BY channel`,
        [seed.tenantId, `dues-reminder:${invoiceId}:${k}`],
      );
    // CT O2: a tick at 09:59 property time on the reminder day sends nothing (the send time is 10:00).
    h.clock.setAt(at(first, '04:29'));
    await reminderTick();
    expect(await reminders(inv.id, first)).toEqual([]);
    expect(await reminders(control.id, first)).toEqual([]);
    h.clock.setAt(at(first));
    await reminderTick();
    expect((await reminders(inv.id, first)).find((m) => m.channel === 'email')?.status).toBe('sent');
    expect((await reminders(control.id, first)).find((m) => m.channel === 'email')?.status).toBe('sent');
    const t = await trail('receivables.dues.reminder', 'invoiceId', inv.id);
    expect(t.inApp).toBeGreaterThanOrEqual(1);
    await payOnline(inv.id);
    h.clock.setAt(at(next));
    await reminderTick();
    // BR-COM-03: the paid invoice's next reminder is never raised; the open control invoice's is sent at the same tick.
    expect(await reminders(inv.id, next)).toEqual([]);
    expect((await reminders(control.id, next)).find((m) => m.channel === 'email')?.status).toBe('sent');
  }, 600_000);
});
