import {
  CHEQUE_BOUNCED,
  INVOICE_RUN_POSTED,
  PAYMENT_CONFIRMATION_REQUESTED,
  PAYMENT_REVERSAL_REQUESTED,
  PAYMENT_REVERSED,
  ReceivablesCatalogueNotifier,
  type CatalogueNotifyOutcome,
} from '@propsquare/application-receivables';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { communicationsPipeline } from './support/e2e-communications';
import { drainRunPosts, uowOf } from './support/e2e-worker';
import { startHarness, type Harness } from './support/harness';
import { todayIst } from './support/receivables-invariants';
import { BANK, LINE, makeProperty, newGstin, newKey, postInvoice, sql, unitBody } from './support/receivables-s2';
import { accountOf } from './support/receivables-s3';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import { buildWorld, freshToken, type TenantWorld, type World } from './support/world';

/**
 * I7 slice 5 (COM-02, OQ-91, OQ-145, OQ-321, OQ-332, BR-COM-06; NFR-08) over the real API, producers, published queries and
 * Communications pipeline (intake, dispatch, fake email): each receivables catalogue row from the state change through the
 * receivables catalogue notifier (as the worker composes it) to the rendered email of its recipients. Member notices reach the
 * bill-to member; staff notices reach exactly the staff holding the permission in the property (never staff of another property
 * or tenant, never a role without the permission). Synthetic data only.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let admin: string;
let P: string;
let pipeline: ReturnType<typeof communicationsPipeline>;
let notifier: ReceivablesCatalogueNotifier;
const units: Record<string, string> = {};
const members: Record<string, { id: string; email: string; name: string }> = {};
const handled = new Set<string>();
const PAY = (p: string) => `/properties/${p}/payments`;
const offline = (token: string, body: unknown) =>
  h.req('post', `${PAY(P)}/offline`, { token, body, headers: { 'Idempotency-Key': newKey(h) } });
const acct = async (code: string) => (await accountOf(h, P, units[code]!))!.id;
const today = () => todayIst(h);

async function memberOn(code: string, name: string): Promise<void> {
  const id = h.ids.next();
  const email = `member.${id.slice(-12)}@example.test`;
  await sql(
    h,
    `INSERT INTO residency.member (id, tenant_id, property_id, name, email, status) VALUES ($1,$2,$3,$4,$5,'active')`,
    [id, a.tenantId, P, name, email],
  );
  const res = await h.post(`/properties/${P}/units/${units[code]!}/occupancies`, admin, {
    memberId: id,
    type: 'owner',
    startDate: '2026-01-01',
    isPrimary: true,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  members[code] = { id, email, name };
}

/** Delivers every new receivables event of `type` to the catalogue notifier, as the worker's handlers do (payload as written). */
async function notify(type: string, aggregateId: string, propertyId = P): Promise<CatalogueNotifyOutcome[]> {
  const rows = await sql<{ id: string; tenant_id: string; property_id: string; payload: never }>(
    h,
    `SELECT id, tenant_id, property_id, payload FROM receivables.outbox_event
      WHERE type = $1 AND property_id = $2 AND aggregate_id = $3 ORDER BY occurred_at, id`,
    [type, propertyId, aggregateId],
  );
  const out: CatalogueNotifyOutcome[] = [];
  for (const r of rows) {
    if (handled.has(r.id)) continue;
    handled.add(r.id);
    const input = { eventId: r.id, tenantId: r.tenant_id, propertyId: r.property_id, payload: r.payload };
    if (type === CHEQUE_BOUNCED) out.push(await notifier.handleChequeBounced(input));
    else if (type === PAYMENT_REVERSED) out.push(await notifier.handlePaymentReversed(input));
    else if (type === PAYMENT_CONFIRMATION_REQUESTED) out.push(await notifier.handleConfirmationRequested(input));
    else if (type === PAYMENT_REVERSAL_REQUESTED) out.push(await notifier.handleReversalRequested(input));
    else if (type === INVOICE_RUN_POSTED) out.push(await notifier.handleRunEvent('posted', input));
  }
  return out;
}

/** The emails the pipeline sent since `from`, as [to, subject, text]. */
const sentSince = (from: number) => pipeline.email.sent.slice(from).map((m) => [m.to, m.subject, m.text] as const);

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  admin = await freshToken(h, a.admin);
  P = a.p1;
  pipeline = communicationsPipeline(h);
  const s = h.built.services;
  notifier = new ReceivablesCatalogueNotifier({
    uow: uowOf(h),
    contacts: {
      primaryOccupants: (t, p, unitIds, asOf) => s.residencyQueries.getPrimaryOccupants(t, p, [...unitIds], asOf),
    },
    clock: h.clock,
  });
  await setLevels(h, P, admin);
  await node(h, P, admin, { name: 'Tower K' });
  await unitType(h, P, admin, 'Flat', 'flat');
  const codes = ['K-1', 'K-2', 'K-3', 'K-4'];
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...codes.map((c) => `${c},Flat,Tower K,,,,vacant`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/units/import`, admin, csv)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${P}/units`, admin)) units[u.code as string] = u.id as string;
  await expectStatus(
    await h.req('post', `/properties/${P}/collecting-entities`, {
      token: admin,
      body: { legalName: 'Slice Five Catalogue Trust', taxRegistration: newGstin(), bank: BANK },
      headers: { 'Idempotency-Key': newKey(h) },
    }),
    201,
  );
  for (const [code, name] of [
    ['K-1', 'Synthetic Bounce Owner'],
    ['K-2', 'Synthetic Reversal Owner'],
    ['K-3', 'Synthetic Pending Owner'],
    ['K-4', 'Synthetic Failed Owner'],
  ] as const)
    await memberOn(code, name);
  for (const c of codes) expect((await postInvoice(h, admin, P, unitBody(units[c]!, [LINE]))).status).toBe(201);
}, 600_000);

afterAll(async () => {
  await h?.close();
});

describe('OQ-321 member notices of the receivables catalogue', () => {
  it('OQ-321 / PAY-05: a bounced cheque tells the bill-to member by email (amount, date, account, link)', async () => {
    const from = pipeline.email.sent.length;
    const chq = await offline(a.accountant.accessToken, {
      accountId: await acct('K-1'),
      mode: 'cheque',
      amountMinor: 118_000,
      paymentDate: today(),
      bankName: 'Synthetic Test Bank',
      chequeNumber: '004321',
      chequeDate: today(),
    });
    expect(chq.status, JSON.stringify(chq.body)).toBe(201);
    const dep = await h.req('post', `${PAY(P)}/${chq.body.id}/cheque-status`, {
      token: a.accountant.accessToken,
      body: { version: chq.body.version, status: 'deposited', date: today() },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(dep.status, JSON.stringify(dep.body)).toBe(200);
    const bounce = await h.req('post', `${PAY(P)}/${chq.body.id}/cheque-status`, {
      token: a.accountant.accessToken,
      body: { version: dep.body.version, status: 'bounced', date: today(), reason: 'Funds insufficient' },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(bounce.status, JSON.stringify(bounce.body)).toBe(200);
    expect(await notify(CHEQUE_BOUNCED, chq.body.id)).toEqual(['sent']);
    await pipeline.run(a.tenantId);
    const sent = sentSince(from);
    expect(sent.map(([to, subject]) => [to, subject])).toEqual([[members['K-1']!.email, 'Your cheque was returned']]);
    expect(sent[0]![2]).toContain('₹1,180.00');
    expect(sent[0]![2]).toContain(`/me/payments/${chq.body.id}`);
    expect(sent[0]![2]).not.toMatch(/\{\{/);
  });

  it('OQ-321 / PAY-07: a reversed payment tells the bill-to member; a repeated delivery of the event sends nothing more', async () => {
    const paid = await offline(a.accountant.accessToken, {
      accountId: await acct('K-2'),
      mode: 'cash',
      amountMinor: 118_000,
      paymentDate: today(),
    });
    const asked = await h.req('post', `${PAY(P)}/${paid.body.id}/reversal-requests`, {
      token: a.accountant.accessToken,
      body: { reason: 'Synthetic wrong flat' },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    const request = (asked.body.reversalRequests as { id: string; state: string; version: number }[]).find(
      (r) => r.state === 'pending',
    )!;
    const done = await h.req('post', `${PAY(P)}/${paid.body.id}/reversal-requests/${request.id}/approve`, {
      token: a.pm.accessToken,
      body: { version: request.version },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    const from = pipeline.email.sent.length;
    expect(await notify(PAYMENT_REVERSED, paid.body.id)).toEqual(['sent']);
    await pipeline.run(a.tenantId);
    expect(sentSince(from).map(([to, subject]) => [to, subject])).toEqual([
      [members['K-2']!.email, 'A payment was reversed'],
    ]);
    // BR-COM-02 / ADR-0006: the same event again (a redelivery) is a duplicate for the notifier and sends nothing.
    const [ev] = await sql<{ id: string; payload: never }>(
      h,
      `SELECT id, payload FROM receivables.outbox_event WHERE type = $1 AND aggregate_id = $2`,
      [PAYMENT_REVERSED, paid.body.id],
    );
    expect(
      await notifier.handlePaymentReversed({
        eventId: ev!.id,
        tenantId: a.tenantId,
        propertyId: P,
        payload: ev!.payload,
      }),
    ).toBe('duplicate');
    await pipeline.run(a.tenantId);
    expect(pipeline.email.sent.length).toBe(from + 1);
  });

  it('COM-02: a payment that failed tells the user who opened it (recordedBy), with the account and the retry link', async () => {
    const paid = await offline(a.accountant.accessToken, {
      accountId: await acct('K-4'),
      mode: 'cash',
      amountMinor: 118_000,
      paymentDate: today(),
    });
    const from = pipeline.email.sent.length;
    // The online failure is the gateway's (I5 slice 4); the notifier reads only who opened the payment, so the event is replayed
    // here over a stored payment.
    expect(
      await notifier.handlePaymentFailed({
        eventId: h.ids.next(),
        tenantId: a.tenantId,
        propertyId: P,
        payload: { paymentId: paid.body.id, amountMinor: '118000', failedOn: today() },
      }),
    ).toBe('sent');
    await pipeline.run(a.tenantId);
    const sent = sentSince(from);
    expect(sent.map(([to, subject]) => [to, subject])).toEqual([
      [a.accountant.email, 'Your payment did not go through'],
    ]);
    expect(sent[0]![2]).not.toMatch(/\{\{/);
  });
});

describe('OQ-332 staff notices by permission, property-scoped', () => {
  // A15 (R35 / OQ-393): the audience follows the approval the payment needs. This back-dated payment is approved by the property
  // manager or tenant admin only, and its recorder (the accountant) never decides it, so the accountant is no longer told.
  it('@isolation OQ-332 / OQ-393 / NFR-08: a back-dated payment awaiting confirmation reaches its approvers (PM, TA) in the property only, never its recorder', async () => {
    const back = new Date(Date.parse(`${today()}T00:00:00Z`) - 40 * 86_400_000).toISOString().slice(0, 10);
    const res = await offline(a.accountant.accessToken, {
      accountId: await acct('K-3'),
      mode: 'cash',
      amountMinor: 118_000,
      paymentDate: back,
    });
    expect(res.body.state).toBe('pending_confirmation');
    const from = pipeline.email.sent.length;
    expect(await notify(PAYMENT_CONFIRMATION_REQUESTED, res.body.id)).toEqual(['sent']);
    await pipeline.run(a.tenantId);
    const sent = sentSince(from);
    const to = sent.map(([t]) => t).sort();
    expect(to).toEqual([a.admin.email, a.pm.email].sort());
    for (const other of [a.frontDesk, a.auditor, a.consumer, a.pm2, w.beta.admin, w.beta.pm])
      expect(to).not.toContain(other.email);
    for (const [, subject, text] of sent) {
      expect(subject).toBe('Payment confirmation needed: ₹1,180.00');
      expect(text).toContain('Synthetic Pending Owner');
      expect(text).toContain('K-3');
      expect(text).toContain(`/staff/payments/${res.body.id}`);
      expect(text).not.toMatch(/\{\{/);
    }
  });

  it('@isolation OQ-332 / PAY-07: a reversal request reaches the staff who may decide it (approve or update) in the property, once each', async () => {
    const paid = await offline(a.accountant.accessToken, {
      accountId: await acct('K-3'),
      mode: 'cash',
      amountMinor: 50_000,
      paymentDate: today(),
    });
    const from = pipeline.email.sent.length;
    const asked = await h.req('post', `${PAY(P)}/${paid.body.id}/reversal-requests`, {
      token: a.accountant.accessToken,
      body: { reason: 'Synthetic duplicate entry' },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    expect(await notify(PAYMENT_REVERSAL_REQUESTED, paid.body.id)).toEqual(['sent']);
    await pipeline.run(a.tenantId);
    const sent = sentSince(from);
    expect(sent.map(([t]) => t).sort()).toEqual([a.admin.email, a.pm.email].sort());
    for (const [, subject, text] of sent) {
      expect(subject).toBe('Payment reversal requested: ₹500.00');
      expect(text).not.toContain('Synthetic duplicate entry');
      expect(text).not.toMatch(/\{\{/);
    }
  });

  it('OQ-91: a posted invoice run tells the holders of invoice:create (the tenant admin for a property without scoped staff)', async () => {
    const fx = await makeProperty(h, admin, 'Run Notices', { unitCodes: ['RN-1'] });
    const head = await h.post(`/properties/${fx.id}/charge-heads`, admin, {
      name: 'Run notice head',
      taxRateBp: 1800,
      hsnSac: '997212',
      ledgerCode: 'GL-4100',
      allocationPriority: 7,
    });
    expect(head.status, JSON.stringify(head.body)).toBe(201);
    const plan = await h.post(`/properties/${fx.id}/fee-plans`, admin, {
      name: 'Run notice plan',
      cycle: 'monthly',
      lines: [{ kind: 'fixed', chargeHeadId: head.body.id, amountMinor: 100_000 }],
    });
    expect(plan.status, JSON.stringify(plan.body)).toBe(201);
    expect(
      (
        await h.post(`/properties/${fx.id}/fee-plan-assignments`, admin, {
          feePlanId: plan.body.id,
          targetType: 'unit',
          targetId: fx.units['RN-1'],
        })
      ).status,
    ).toBe(201);
    const run = await h.req('post', `/properties/${fx.id}/invoice-runs`, {
      token: admin,
      body: { kind: 'recurring', period: today() },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const posted = await h.req('post', `/properties/${fx.id}/invoice-runs/${run.body.id}/post`, {
      token: admin,
      body: { version: run.body.version },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(posted.status, JSON.stringify(posted.body)).toBe(202);
    await drainRunPosts(h, fx.id);
    const from = pipeline.email.sent.length;
    expect(await notify(INVOICE_RUN_POSTED, run.body.id, fx.id)).toEqual(['sent']);
    await pipeline.run(a.tenantId);
    const sent = sentSince(from);
    expect(sent.map(([t]) => t)).toEqual([a.admin.email]);
    expect(sent[0]![1]).toMatch(/^Invoice run .+ posted$/);
    expect(sent[0]![2]).toContain('posted 1 invoices');
    expect(sent[0]![2]).toContain(`/staff/invoice-runs/${run.body.id}`);
    expect(sent[0]![2]).not.toMatch(/\{\{/);
  });

  // A15 (R32 / OQ-388): a tenant-level notice signs off with {{tenant.name}} (migration 0131), so the email is sent now; before the
  // ruling it failed closed (merge_value_missing) on {{property.name}}.
  it('BR-COM-06 / OQ-336 / OQ-388: the plan-limit alert reaches the tenant administrators only (in-app and email, signed by the tenant)', async () => {
    const from = pipeline.email.sent.length;
    const out = await pipeline.intake.planLimitReached({
      eventId: h.ids.next(),
      tenantId: a.tenantId,
      payload: { usageMonth: '2026-12', limitCount: 1000, totalCount: 1000 },
    });
    expect(out).toMatchObject({ duplicate: false, notifications: 1 });
    await pipeline.run(a.tenantId);
    const notices = await sql<{ recipient_key: string }>(
      h,
      `SELECT recipient_key FROM communications.notification WHERE tenant_id = $1 AND template_key = 'communications.plan_limit_reached'`,
      [a.tenantId],
    );
    expect(notices.map((n) => n.recipient_key)).toEqual([`user:${a.admin.userId}`]);
    const items = await sql<{ recipient_id: string }>(
      h,
      `SELECT recipient_id::text AS recipient_id FROM communications.in_app_item
        WHERE tenant_id = $1 AND template_key = 'communications.plan_limit_reached'`,
      [a.tenantId],
    );
    expect(items.map((i) => i.recipient_id)).toEqual([a.admin.userId]);
    const emails = await sql<{ status: string; failure_code: string | null }>(
      h,
      `SELECT status, failure_code FROM communications.message
        WHERE tenant_id = $1 AND template_key = 'communications.plan_limit_reached' AND channel = 'email'`,
      [a.tenantId],
    );
    expect(emails.map((e) => e.status)).toEqual(['sent']);
    const sent = sentSince(from);
    expect(sent.map(([t]) => t)).toEqual([a.admin.email]);
    expect(sent[0]![2]).not.toMatch(/\{\{/);
    expect(sent[0]![2]).toMatch(/Regards,\n.+$/);
  });
});

// ---- contract-tester additions (I7 slice 5 mutation review) ----
describe('OQ-332 the in-app staff notice links to the staff page (mutation review)', () => {
  it('OQ-332 / COM-01: the in-app item of a payment awaiting confirmation links to /staff/payments/{id}, never /me (A07)', async () => {
    const back = new Date(Date.parse(`${today()}T00:00:00Z`) - 45 * 86_400_000).toISOString().slice(0, 10);
    const res = await offline(a.accountant.accessToken, {
      accountId: await acct('K-3'),
      mode: 'cash',
      amountMinor: 21_000,
      paymentDate: back,
    });
    expect(res.body.state).toBe('pending_confirmation');
    expect(await notify(PAYMENT_CONFIRMATION_REQUESTED, res.body.id)).toEqual(['sent']);
    await pipeline.run(a.tenantId);
    const list = await h.req('get', '/me/notifications?limit=50', { token: a.pm.accessToken });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    const mine = (list.body.items as { templateKey: string; body: string }[]).filter(
      (i) => i.templateKey === 'staff.payment.confirmation_needed' && i.body.includes(res.body.id),
    );
    expect(mine).toHaveLength(1);
    expect(mine[0]!.body).toContain(`/staff/payments/${res.body.id}`);
    expect(mine[0]!.body).not.toContain(`/me/payments/${res.body.id}`);
  });
});

// ---- contract-tester probe F3 (I7 slice 5): failed on 8d56f8ed; passes with OQ-393 ----
// The confirmation notice goes to every holder of payment:update (tenant admin, property manager, accountant) whatever approval
// the payment needs. BR-PAY-06 / BR-PAY-07 (payment-approvals.ts APPROVER_ROLES): a back-dated payment is approved by a property
// manager or tenant admin only, a cash-limit one by an accountant only, and the person who recorded it never decides it
// (canDecideApproval). So the accountant who recorded a back-dated payment is told to confirm what they may not confirm
// (proposed OQ-393: the audience per approval kind, excluding the recorder).
describe('probe F3: the confirmation notice reaches only people who may confirm', () => {
  it('BR-PAY-06 / OQ-332: a back-dated payment recorded by the accountant is announced to the PM and tenant admin, not to its recorder', async () => {
    const back = new Date(Date.parse(`${today()}T00:00:00Z`) - 50 * 86_400_000).toISOString().slice(0, 10);
    const res = await offline(a.accountant.accessToken, {
      accountId: await acct('K-3'),
      mode: 'bank_transfer',
      reference: 'SYNTH-PROBE-F3',
      amountMinor: 33_000,
      paymentDate: back,
    });
    expect(res.body.state, JSON.stringify(res.body)).toBe('pending_confirmation');
    const from = pipeline.email.sent.length;
    await notify(PAYMENT_CONFIRMATION_REQUESTED, res.body.id);
    await pipeline.run(a.tenantId);
    const to = sentSince(from)
      .map(([t]) => t)
      .sort();
    expect(to).toEqual([a.admin.email, a.pm.email].sort());
  });
});

// ---- contract-tester probe F2 (I7 slice 5): failed on 8d56f8ed; passes with OQ-392 ----
// handleReversalRequested writes one request per decision permission with its own idempotency key. A user may hold several roles
// (identity.role_assignment is unique per role): a tenant administrator (payment.reversal:update) who is also the property's
// manager (payment.reversal:approve) is expanded into both audiences and is told twice (proposed OQ-392).
describe('probe F2: one staff member holding both reversal permissions', () => {
  it('PAY-07 / OQ-332: a tenant admin who is also the property manager hears of one reversal request once', async () => {
    await sql(
      h,
      `INSERT INTO identity.role_assignment (id, tenant_id, user_id, role, property_id, status)
       VALUES ($1, $2, $3, 'PROPERTY_MANAGER', $4, 'active')`,
      [h.ids.next(), a.tenantId, a.admin.userId, P],
    );
    const paid = await offline(a.accountant.accessToken, {
      accountId: await acct('K-3'),
      mode: 'cash',
      amountMinor: 40_000,
      paymentDate: today(),
    });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    const from = pipeline.email.sent.length;
    const asked = await h.req('post', `${PAY(P)}/${paid.body.id}/reversal-requests`, {
      token: a.accountant.accessToken,
      body: { reason: 'Synthetic probe entry' },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    await notify(PAYMENT_REVERSAL_REQUESTED, paid.body.id);
    await pipeline.run(a.tenantId);
    const to = sentSince(from).map(([t]) => t);
    expect(to.filter((t) => t === a.admin.email)).toHaveLength(1);
  });
});

// ---- I7 slice 5 fix pass (R32 M3): an ad-hoc run has no period; its notices are labelled by the issue date ----
describe('M3 (R32) the notices of an ad-hoc invoice run', () => {
  it('M3: awaiting approval, posted and failed notices of an ad-hoc run name it "ad hoc, <issue date>" and render whole', async () => {
    const fx = await makeProperty(h, admin, 'Ad Hoc Notices', { unitCodes: ['AH-1'] });
    const head = await h.post(`/properties/${fx.id}/charge-heads`, admin, {
      name: 'Ad hoc notice head',
      taxRateBp: 1800,
      hsnSac: '997212',
      ledgerCode: 'GL-4100',
      allocationPriority: 7,
    });
    expect(head.status, JSON.stringify(head.body)).toBe(201);
    const run = await h.req('post', `/properties/${fx.id}/invoice-runs`, {
      token: admin,
      body: {
        kind: 'ad_hoc',
        targets: [{ kind: 'unit', id: fx.units['AH-1'] }],
        lines: [{ chargeHeadId: head.body.id, amountMinor: 50_000, description: 'Synthetic levy' }],
      },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const posted = await h.req('post', `/properties/${fx.id}/invoice-runs/${run.body.id}/post`, {
      token: admin,
      body: { version: run.body.version },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(posted.status, JSON.stringify(posted.body)).toBe(202);
    await drainRunPosts(h, fx.id);
    const [issue] = await sql<{ d: string }>(
      h,
      `SELECT to_char(issue_date, 'DD-MM-YYYY') AS d FROM receivables.invoice_run WHERE id = $1`,
      [run.body.id],
    );
    const label = `ad hoc, ${issue!.d}`;
    const from = pipeline.email.sent.length;
    expect(await notify(INVOICE_RUN_POSTED, run.body.id, fx.id)).toEqual(['sent']);
    // The awaiting approval and failed notices read the same stored run (replayed here: this run neither waited nor failed).
    for (const kind of ['awaiting_approval', 'failed'] as const)
      expect(
        await notifier.handleRunEvent(kind, {
          eventId: h.ids.next(),
          tenantId: a.tenantId,
          propertyId: fx.id,
          payload: { runId: run.body.id },
        }),
      ).toBe('sent');
    await pipeline.run(a.tenantId);
    const sent = sentSince(from);
    expect(sent).toHaveLength(3);
    for (const [to, subject, text] of sent) {
      expect(to).toBe(a.admin.email);
      expect(`${subject}\n${text}`).toContain(label);
      expect(`${subject}\n${text}`).not.toMatch(/\{\{/);
    }
  });
});
