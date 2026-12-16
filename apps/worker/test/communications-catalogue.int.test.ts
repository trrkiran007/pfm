import { BookingEvents } from '@propsquare/application-bookings';
import { PREFERENCE_BACKFILL_CONSUMER } from '@propsquare/application-communications';
import type { EventEnvelope } from '@propsquare/contracts';
import { FakeEmailChannel, FakeWhatsAppChannel } from '@propsquare/infrastructure-communications';
import { UuidV7Generator } from '@propsquare/platform';
import type { Clock } from '@propsquare/shared-kernel';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDispatcher, secretMessageInvitationSender, type WorkerDeps } from '../src/composition/build';
import { corePayload, seedBooking, seedTenant, writeOutbox } from './support/bookings';
import { startWorkerDb, type WorkerDb } from './support/db';
import { workerDeps } from './support/deps';

/**
 * I7 slice 5 (COM-02, OQ-261, OQ-296 / OQ-370, OQ-322, OQ-331, OQ-332, OQ-343; ADR-0018, BR-COM-02, NFR-08) through the real
 * worker composition: the bookings staff notices from the real producer (BookingStaffNotifier on the bookings events) through
 * intake (the staff audience expanded by permission and property) and dispatch to the fake email; the receipt notice's email with
 * the PDF attached (and retried while the PDF is not rendered); the deposit released wording as it renders; the worker's
 * invitation sender over SecretMessageCommand. The other contexts' published reads are faked at their boundary.
 */
let db: WorkerDb;
const ids = new UuidV7Generator();
const kek = randomBytes(32);
const now = new Date('2026-12-13T04:30:00.000Z');
const clock: Clock = { now: () => now };
const START = new Date('2026-12-20T04:30:00.000Z');
const UNIT = ids.next();
const STAFF = ids.next();
const PDF = new Uint8Array(Buffer.from('%PDF-1.7 synthetic receipt'));
const SCHEMAS = ['bookings', 'receivables', 'communications'] as const;

beforeAll(async () => {
  db = await startWorkerDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

function harness(opts: { pdf?: Uint8Array | null; staffProperty?: () => string; realStaff?: boolean } = {}) {
  const email = new FakeEmailChannel();
  const whatsapp = new FakeWhatsAppChannel();
  const pdfAsks: unknown[] = [];
  const deliveryQueries = {
    properties: {
      facts: async (_t: string, list: readonly string[]) =>
        list.map((id) => ({
          id,
          name: 'Synthetic Meadows',
          status: 'active',
          timezone: 'Asia/Kolkata',
          notificationTypes: [
            'payment_received',
            'booking_money',
            'approval_needed',
            'staff_operational',
            'booking_confirmed',
          ],
        })),
    },
    plans: { enabledChannels: async () => ['in_app', 'email'], monthlyNotificationLimit: async () => null },
    members: {
      getMembers: async (_t: string, _p: string, list: readonly string[]) =>
        list.map((id) => ({
          id,
          name: 'Synthetic Resident',
          email: 'resident@example.test',
          mobile: null,
          status: 'active',
          memberNo: null,
        })),
    },
    userContacts: {
      contacts: async (_t: string, userIds: readonly string[]) =>
        new Map(userIds.map((u) => [u, { email: `staff.${u.slice(-6)}@example.test`, mobile: null }] as const)),
    },
    staffNames: {
      displayNames: async (_t: string, userIds: readonly string[]) =>
        new Map(userIds.map((u) => [u, 'Synthetic Staff'] as const)),
    },
    // OQ-332: the holders of a permission in a property (identity's published query, faked at its boundary).
    staff: {
      withPermission: async (_t: string, propertyId: string | null, permission: string) =>
        permission === 'booking:update' && propertyId === opts.staffProperty?.() ? [STAFF] : [],
    },
    display: {
      invoices: async () => [],
      receipts: async (_t: string, _p: string, list: readonly string[]) =>
        list.map((id) => ({
          id,
          number: 'RC/2026-27/000007',
          amountMinor: '118000',
          date: '2026-12-13',
          unitId: UNIT,
        })),
      payments: async (_t: string, _p: string, list: readonly string[]) =>
        list.map((id) => ({ id, amountMinor: '250000', date: '2026-12-13', unitId: UNIT })),
      bookings: async (_t: string, _p: string, list: readonly string[]) =>
        list.map((id) => ({
          id,
          amenityName: 'Synthetic Court',
          startsAt: START.toISOString(),
          endsAt: new Date(START.getTime() + 3_600_000).toISOString(),
          unitId: UNIT,
        })),
      unitCodes: async (_t: string, _p: string, list: readonly string[]) =>
        new Map(list.map((id) => [id, 'A-101'] as const)),
      tenantName: async () => 'Synthetic Estates',
    },
    // OQ-322: Receivables' published read of the rendered receipt PDF (faked at its boundary).
    receiptAttachments: {
      receiptPdf: async (_t: string, _p: string, ref: unknown) => {
        pdfAsks.push(ref);
        return opts.pdf === undefined || opts.pdf === null ? null : { fileName: 'receipt.pdf', content: opts.pdf };
      },
    },
  };
  // Tester observation (slice 5 fix): `realStaff` resolves the audience through identity's published query on the database.
  const { staff: fakeStaff, ...withoutStaff } = deliveryQueries;
  const deps: WorkerDeps = {
    ...workerDeps(db, kek),
    clock,
    messaging: { email, whatsapp },
    deliveryQueries: opts.realStaff ? withoutStaff : { ...withoutStaff, staff: fakeStaff },
    jitter: () => 0,
    catalogueNotices: true,
  };
  const dispatcher = buildDispatcher(deps);
  const seen = new Set<string>();
  const pump = async (tenantId: string) => {
    for (let round = 0; round < 10; round += 1) {
      const fresh: EventEnvelope[] = [];
      for (const schema of SCHEMAS) {
        const { rows } = await db.superPool.query<{
          id: string;
          type: string;
          occurred_at: Date;
          property_id: string | null;
          aggregate_id: string;
          payload: Record<string, unknown>;
        }>(
          `SELECT id, type, occurred_at, property_id, aggregate_id, payload FROM ${schema}.outbox_event
            WHERE tenant_id = $1 ORDER BY id`,
          [tenantId],
        );
        for (const r of rows)
          if (!seen.has(r.id))
            fresh.push({
              id: r.id,
              type: r.type,
              occurredAt: new Date(r.occurred_at).toISOString(),
              tenantId,
              propertyId: r.property_id,
              aggregateId: r.aggregate_id,
              payload: r.payload,
              traceparent: null,
            });
      }
      if (fresh.length === 0) return;
      for (const e of fresh) {
        seen.add(e.id);
        await dispatcher.deliver(e, 1, async () => undefined);
      }
    }
    throw new Error('the outboxes did not drain');
  };
  return { deps, dispatcher, email, pump, pdfAsks };
}

async function backfilledTenant(): Promise<string> {
  const tenant = await seedTenant(db);
  await db.superPool.query(
    `INSERT INTO communications.inbox_event (consumer, event_id, tenant_id) VALUES ($1, $2, $2)`,
    [PREFERENCE_BACKFILL_CONSUMER, tenant],
  );
  return tenant;
}

async function writeRequest(
  schema: 'bookings' | 'receivables',
  tenantId: string,
  propertyId: string,
  templateKey: string,
  memberId: string,
  data: Record<string, unknown>,
): Promise<void> {
  const id = ids.next();
  await db.superPool.query(
    `INSERT INTO ${schema}.outbox_event (id, tenant_id, property_id, type, aggregate_id, payload, occurred_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, now())`,
    [
      id,
      tenantId,
      propertyId,
      `${schema}.notification.requested.v1`,
      memberId,
      JSON.stringify({
        templateKey,
        idempotencyKey: id,
        recipient: { kind: 'member', memberId },
        channel: null,
        unitId: UNIT,
        data,
      }),
    ],
  );
}

const messagesOf = async (tenantId: string) =>
  (
    await db.superPool.query<{ template_key: string; channel: string; status: string; failure_code: string | null }>(
      `SELECT template_key, channel, status, failure_code FROM communications.message WHERE tenant_id = $1 ORDER BY id`,
      [tenantId],
    )
  ).rows;

describe('OQ-332 / OQ-261 bookings staff notices from the real producer', () => {
  it('@isolation OQ-332: a booking awaiting approval reaches the holders of booking:update in its property, by email with its facts', async () => {
    const tenant = await backfilledTenant();
    const b = await seedBooking(db, tenant, { status: 'pending_approval', startsAt: START });
    const { pump, email } = harness({ staffProperty: () => b.scope.property });
    await writeOutbox(
      db,
      tenant,
      b.scope.property,
      BookingEvents.pendingApproval,
      b.id,
      corePayload(b, 'pending_approval', START),
    );
    await pump(tenant);
    const staffMail = email.sent.filter((m) => m.to.startsWith('staff.'));
    expect(staffMail.map((m) => [m.to, m.subject])).toEqual([
      [`staff.${STAFF.slice(-6)}@example.test`, 'Approval needed: Synthetic Court for Synthetic Resident'],
    ]);
    expect(staffMail[0]!.text).toContain(`/staff/bookings/${b.id}`);
    expect(staffMail[0]!.text).not.toMatch(/\{\{/);
    const staffRows = (await messagesOf(tenant)).filter((m) => m.template_key === 'staff.booking.approval_needed');
    expect(staffRows.map((m) => [m.channel, m.status])).toEqual([['email', 'sent']]);
  });

  it('@isolation OQ-332 / NFR-08: staff of another property hear nothing (the audience is resolved in the notice’s property)', async () => {
    const tenant = await backfilledTenant();
    const b = await seedBooking(db, tenant, { status: 'pending_approval', startsAt: START });
    const { pump, email } = harness({ staffProperty: () => ids.next() });
    await writeOutbox(
      db,
      tenant,
      b.scope.property,
      BookingEvents.pendingApproval,
      b.id,
      corePayload(b, 'pending_approval', START),
    );
    await pump(tenant);
    expect(email.sent.filter((m) => m.to.startsWith('staff.'))).toEqual([]);
  });

  it('OQ-261: a reversed payment of a booking tells the booking staff (amount and booking link); redelivered, nothing more', async () => {
    const tenant = await backfilledTenant();
    const b = await seedBooking(db, tenant, { status: 'confirmed', startsAt: START });
    const { pump, email, dispatcher } = harness({ staffProperty: () => b.scope.property });
    const event = await writeOutbox(db, tenant, b.scope.property, BookingEvents.paymentReversed, b.id, {
      bookingId: b.id,
      paymentId: ids.next(),
      amenityId: b.scope.amenity,
      occurredAt: now.toISOString(),
    });
    await pump(tenant);
    await dispatcher.deliver(event, 1, async () => undefined);
    await pump(tenant);
    const staffMail = email.sent.filter((m) => m.to.startsWith('staff.'));
    expect(staffMail.map((m) => m.subject)).toEqual(['Booking payment reversed: Synthetic Court']);
    expect(staffMail[0]!.text).toContain('₹2,500.00');
    expect(staffMail[0]!.text).not.toMatch(/\{\{/);
  });
});

describe('OQ-322 the receipt notice attaches its PDF by email', () => {
  it('OQ-322: the email of receipt issued carries receipt.pdf (read by UUID now); the link is /me/receipts/{id}; no token', async () => {
    const tenant = await backfilledTenant();
    const property = ids.next();
    const receiptId = ids.next();
    const { pump, email, pdfAsks } = harness({ pdf: PDF });
    await writeRequest('receivables', tenant, property, 'receivables.receipt.issued', ids.next(), {
      receiptId,
      state: 'issued',
      receiptVersion: 1,
    });
    await pump(tenant);
    expect(email.sent).toHaveLength(1);
    expect(email.sent[0]!.attachments).toEqual([
      { fileName: 'receipt.pdf', contentType: 'application/pdf', content: PDF },
    ]);
    expect(email.sent[0]!.text).toContain(`/me/receipts/${receiptId}`);
    expect(email.sent[0]!.text).not.toMatch(/verify|token=/i);
    expect(pdfAsks).toEqual([{ receiptId, reprintId: null }]);
  });

  it('OQ-322 / BR-COM-04: while the PDF is not rendered the email is not sent without it (transient attachment_unavailable)', async () => {
    const tenant = await backfilledTenant();
    const { pump, email } = harness({ pdf: null });
    await writeRequest('receivables', tenant, ids.next(), 'receivables.receipt.issued', ids.next(), {
      receiptId: ids.next(),
      state: 'issued',
      receiptVersion: 1,
    });
    await pump(tenant);
    expect(email.sent).toEqual([]);
    const [m] = (await messagesOf(tenant)).filter((x) => x.channel === 'email');
    expect(m).toMatchObject({ status: 'queued', failure_code: 'attachment_unavailable' });
  });

  it('OQ-322: a duplicate copy attaches the copy (its reprint id is asked for)', async () => {
    const tenant = await backfilledTenant();
    const receiptId = ids.next();
    const reprintId = ids.next();
    const { pump, email, pdfAsks } = harness({ pdf: PDF });
    await writeRequest('receivables', tenant, ids.next(), 'receivables.receipt.duplicate', ids.next(), {
      receiptId,
      reprintId,
    });
    await pump(tenant);
    expect(email.sent[0]!.attachments?.map((a) => a.fileName)).toEqual(['receipt.pdf']);
    expect(pdfAsks).toEqual([{ receiptId, reprintId }]);
  });
});

describe('OQ-296 / OQ-370 the deposit released wording as it is delivered', () => {
  it('OQ-370: the email says how much was kept and how much of the credit went against the booking invoice', async () => {
    const tenant = await backfilledTenant();
    const { pump, email } = harness();
    await writeRequest('bookings', tenant, ids.next(), 'booking.deposit_released', ids.next(), {
      bookingId: ids.next(),
      requestedMinor: '350000',
      creditedMinor: '350000',
      appliedMinor: '150000',
      heldMinor: '500000',
      deductedMinor: '150000',
    });
    await pump(tenant);
    expect(email.sent).toHaveLength(1);
    expect(email.sent[0]!.text).toContain(
      '₹1,500.00 was kept and ₹3,500.00 is credited to your account, of which ₹1,500.00 went against your booking invoice',
    );
  });
});

describe('OQ-331 / OQ-343 the worker invitation sender over SecretMessageCommand', () => {
  it('OQ-343: an email member invitation is sent untracked with one secret_message row; a provider failure throws so the job retries', async () => {
    const tenant = await seedTenant(db);
    const email = new FakeEmailChannel();
    const deps: WorkerDeps = {
      ...workerDeps(db, kek),
      clock,
      messaging: { email, whatsapp: new FakeWhatsAppChannel() },
    };
    const sender = secretMessageInvitationSender(deps, { tenantName: async () => 'Synthetic Estates' });
    const invitationId = ids.next();
    const input = {
      to: { kind: 'email' as const, value: 'member.invitee@example.test' },
      token: 'SynthWorkerInviteToken0001abcdefghijklmnop',
      tenantName: 'Synthetic Estates',
      role: 'CONSUMER' as const,
      expiresAt: new Date('2026-12-20T04:30:00.000Z'),
      invitationId,
      tenantId: tenant,
      propertyId: ids.next(),
    };
    email.failNext('transient');
    await expect(sender.send(input)).rejects.toThrow();
    await sender.send(input);
    expect(email.sent).toHaveLength(1);
    expect(email.sent[0]!.clientReference).toMatch(/^untracked-/);
    const { rows } = await db.superPool.query(
      `SELECT status, attempts FROM communications.secret_message WHERE tenant_id = $1 AND source_id = $2`,
      [tenant, invitationId],
    );
    expect(rows).toEqual([{ status: 'sent', attempts: 2 }]);
  });
});

// ---- contract-tester additions (I7 slice 5 mutation review) ----
describe('OQ-322 a receipt store that cannot be read (mutation review)', () => {
  it('OQ-322 / BR-COM-04: a read of the PDF that throws is the transient attachment_unavailable (retried), never a crash or a send without it (A05)', async () => {
    const tenant = await backfilledTenant();
    const hh = harness({ pdf: PDF });
    (hh.deps.deliveryQueries!.receiptAttachments as { receiptPdf: unknown }).receiptPdf = async () => {
      throw new Error('synthetic object store outage');
    };
    await writeRequest('receivables', tenant, ids.next(), 'receivables.receipt.issued', ids.next(), {
      receiptId: ids.next(),
      state: 'issued',
      receiptVersion: 1,
    });
    await hh.pump(tenant);
    expect(hh.email.sent).toEqual([]);
    const [m] = (await messagesOf(tenant)).filter((x) => x.channel === 'email');
    expect(m).toMatchObject({ status: 'queued', failure_code: 'attachment_unavailable' });
  });
});

describe('OQ-331 the worker invitation names the tenant from tenancy (mutation review)', () => {
  // A15 (R32 nit): the caller's tenant name is used; tenancy's published query is read only when the caller has none.
  it('OQ-331: without an override or a caller’s name the worker reads the tenant’s legal name through tenancy’s published query (H12)', async () => {
    const tenant = await seedTenant(db);
    const email = new FakeEmailChannel();
    const deps: WorkerDeps = {
      ...workerDeps(db, kek),
      clock,
      messaging: { email, whatsapp: new FakeWhatsAppChannel() },
    };
    await secretMessageInvitationSender(deps).send({
      to: { kind: 'email', value: 'member.legalname@example.test' },
      token: 'SynthWorkerInviteToken0002abcdefghijklmnop',
      tenantName: '',
      role: 'CONSUMER',
      expiresAt: new Date('2026-12-20T04:30:00.000Z'),
      invitationId: ids.next(),
      tenantId: tenant,
      propertyId: ids.next(),
    });
    expect(email.sent).toHaveLength(1);
    expect(email.sent[0]!.subject).toContain('Synthetic Tenant');
  });
});

describe('OQ-322 the production binding of the receipt attachment read (mutation review)', () => {
  it('OQ-322: with the document deps and no injected read, the worker binds Receivables’ ReceiptAttachmentQuery (an unknown receipt is attachment_unavailable, never an email without the PDF) (H09)', async () => {
    const tenant = await backfilledTenant();
    const base = harness({ pdf: PDF });
    const { receiptAttachments: _injected, ...queries } = base.deps.deliveryQueries!;
    const dispatcher = buildDispatcher({
      ...base.deps,
      deliveryQueries: queries,
      invoicePdf: {
        renderer: {} as never,
        objects: { getObject: async () => PDF } as never,
        log: () => undefined,
      },
    });
    await writeRequest('receivables', tenant, ids.next(), 'receivables.receipt.issued', ids.next(), {
      receiptId: ids.next(),
      state: 'issued',
      receiptVersion: 1,
    });
    const seenHere = new Set<string>();
    for (let round = 0; round < 10; round += 1) {
      let fresh = 0;
      for (const schema of SCHEMAS) {
        const { rows } = await db.superPool.query<{
          id: string;
          type: string;
          occurred_at: Date;
          property_id: string | null;
          aggregate_id: string;
          payload: Record<string, unknown>;
        }>(
          `SELECT id, type, occurred_at, property_id, aggregate_id, payload FROM ${schema}.outbox_event
            WHERE tenant_id = $1 ORDER BY id`,
          [tenant],
        );
        for (const r of rows) {
          if (seenHere.has(r.id)) continue;
          seenHere.add(r.id);
          fresh += 1;
          await dispatcher.deliver(
            {
              id: r.id,
              type: r.type,
              occurredAt: new Date(r.occurred_at).toISOString(),
              tenantId: tenant,
              propertyId: r.property_id,
              aggregateId: r.aggregate_id,
              payload: r.payload,
              traceparent: null,
            },
            1,
            async () => undefined,
          );
        }
      }
      if (fresh === 0) break;
    }
    expect(base.email.sent).toEqual([]);
    const [m] = (await messagesOf(tenant)).filter((x) => x.channel === 'email');
    expect(m).toMatchObject({ status: 'queued', failure_code: 'attachment_unavailable' });
  });
});

// ---- I7 slice 5 fix pass (tester observation): the bookings staff audience through identity's real staff query ----
describe('@isolation OQ-332 / NFR-08 the bookings staff notice with the real staff query', () => {
  it('@isolation OQ-332: only the active booking:update holders of the booking’s property in its tenant are told', async () => {
    const tenant = await backfilledTenant();
    const other = await backfilledTenant();
    const b = await seedBooking(db, tenant, { status: 'pending_approval', startsAt: START });
    const users = {
      here: ids.next(),
      elsewhere: ids.next(),
      otherTenant: ids.next(),
      revoked: ids.next(),
      desk: ids.next(),
    };
    for (const id of Object.values(users))
      await db.superPool.query(`INSERT INTO identity."user" (id, email, status) VALUES ($1, $2, 'active')`, [
        id,
        `staff.${id.slice(-6)}@example.test`,
      ]);
    const grant = (user: string, t: string, role: string, property: string, status = 'active') =>
      db.superPool.query(
        `INSERT INTO identity.role_assignment (id, tenant_id, user_id, role, property_id, status) VALUES ($1, $2, $3, $4, $5, $6)`,
        [ids.next(), t, user, role, property, status],
      );
    await grant(users.here, tenant, 'PROPERTY_MANAGER', b.scope.property);
    await grant(users.elsewhere, tenant, 'PROPERTY_MANAGER', ids.next());
    await grant(users.otherTenant, other, 'PROPERTY_MANAGER', b.scope.property);
    await grant(users.revoked, tenant, 'PROPERTY_MANAGER', b.scope.property, 'revoked');
    await grant(users.desk, tenant, 'AUDITOR', b.scope.property);
    const { pump, email } = harness({ realStaff: true });
    await writeOutbox(
      db,
      tenant,
      b.scope.property,
      BookingEvents.pendingApproval,
      b.id,
      corePayload(b, 'pending_approval', START),
    );
    await pump(tenant);
    const to = email.sent.filter((m) => m.to.startsWith('staff.')).map((m) => m.to);
    expect(to).toEqual([`staff.${users.here.slice(-6)}@example.test`]);
  });
});
