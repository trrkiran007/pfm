import { FakeInvitationSender, HmacSecretHasher, type InvitationSender } from '@propsquare/infrastructure-identity';
import type { EventEnvelope } from '@propsquare/contracts';
import { SystemClock, UuidV7Generator } from '@propsquare/platform';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDispatcher } from '../src/composition/build';
import { startWorkerDb, type WorkerDb } from './support/db';
import { TEST_PEPPER, workerDeps } from './support/deps';

/**
 * M6 (IAM-04, MEM-05, MEM-07, ADR-0006): a member's consumer invitation leaves residency through the outbox.
 * The identity consumer creates the invitation once per request event and sends it after the commit, with a
 * retry that never creates a second invitation. The invitation id comes back to residency as an event.
 */
let db: WorkerDb;
const ids = new UuidV7Generator();
const clock = new SystemClock();
const kek = randomBytes(32);
const requestConsumer = 'identity.member-invitation-request';
const linkConsumer = 'residency.invitation-created-linker';
const requestType = 'residency.member.invitation-requested.v1';
const createdType = 'identity.invitation.created.v1';

beforeAll(async () => {
  db = await startWorkerDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

/** A residency member as the import wrote it: invited, contact on file, not yet linked to an invitation. */
async function invitedMember(tenantId: string, propertyId: string, mobile: string): Promise<string> {
  const id = ids.next();
  await db.superPool.query(
    `INSERT INTO residency.member (id, tenant_id, property_id, name, mobile, preferred_language, notification_prefs,
                                   status, version)
     VALUES ($1, $2, $3, 'Invited Resident', $4, 'en', '{"email": true, "sms": false, "push": true}', 'invited', 1)`,
    [id, tenantId, propertyId, mobile],
  );
  return id;
}

function mobileFor(): string {
  return `+9197${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
}

function requested(opts: { tenantId: string; propertyId: string; memberId: string }): EventEnvelope {
  return {
    id: ids.next(),
    type: requestType,
    occurredAt: clock.now().toISOString(),
    tenantId: opts.tenantId,
    propertyId: opts.propertyId,
    aggregateId: opts.memberId,
    payload: { memberId: opts.memberId, invitedByUserId: ids.next(), requestId: ids.next() },
    traceparent: null,
  };
}

function invitationCreated(opts: {
  tenantId: string;
  invitationId: string;
  role: string;
  propertyId: string;
  correlationId: string | null;
}): EventEnvelope {
  return {
    id: ids.next(),
    type: createdType,
    occurredAt: clock.now().toISOString(),
    tenantId: opts.tenantId,
    propertyId: null,
    aggregateId: opts.invitationId,
    payload: { role: opts.role, propertyIds: [opts.propertyId], correlationId: opts.correlationId },
    traceparent: null,
  };
}

async function invitationsFor(eventId: string): Promise<{ id: string; sent_at: Date | null }[]> {
  const r = await db.superPool.query<{ id: string; sent_at: Date | null }>(
    `SELECT id, sent_at FROM identity.invitation WHERE source_event_id = $1`,
    [eventId],
  );
  return r.rows;
}

/** A sender whose first delivery fails, as a provider outage would. */
function flakySender(sent: { token: string }[]): InvitationSender {
  let failNext = true;
  return {
    async send(m) {
      if (failNext) {
        failNext = false;
        throw new Error('delivery provider unavailable');
      }
      sent.push({ token: m.token });
    },
  };
}

describe('M6 / MEM-05, IAM-04: consumer invitations through the outbox', () => {
  it('M6 / MEM-05: a failed invitation send is retried and creates exactly one invitation', async () => {
    const tenantId = ids.next();
    const propertyId = ids.next();
    const memberId = await invitedMember(tenantId, propertyId, mobileFor());
    const sent: { token: string }[] = [];
    const dispatcher = buildDispatcher(workerDeps(db, kek, flakySender(sent)));
    const event = requested({ tenantId, propertyId, memberId });

    await expect(dispatcher.dispatch(event)).rejects.toThrow('delivery provider unavailable');
    expect(sent).toHaveLength(0);
    expect(await invitationsFor(event.id)).toHaveLength(1);

    const retried = await dispatcher.dispatch(event);

    expect(retried).toEqual({ handled: [requestConsumer], unrouted: false });
    const rows = await invitationsFor(event.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.sent_at).not.toBeNull();
    expect(sent).toHaveLength(1);
    const hasher = new HmacSecretHasher(TEST_PEPPER);
    const token = await db.superPool.query(
      `SELECT count(*)::int AS n FROM identity.invitation_token WHERE token_hash = $1`,
      [hasher.sha256(sent[0]?.token ?? '')],
    );
    expect(token.rows[0].n).toBe(1);
  });

  it('M6 / IAM-04: duplicate invitation-requested delivery sends once and creates one invitation', async () => {
    const tenantId = ids.next();
    const propertyId = ids.next();
    const memberId = await invitedMember(tenantId, propertyId, mobileFor());
    const sender = new FakeInvitationSender();
    const dispatcher = buildDispatcher(workerDeps(db, kek, sender));
    const event = requested({ tenantId, propertyId, memberId });

    const first = await dispatcher.dispatch(event);
    const second = await dispatcher.dispatch(event);

    expect(first).toEqual({ handled: [requestConsumer], unrouted: false });
    expect(second).toEqual({ handled: [requestConsumer], unrouted: false });
    expect(sender.sent).toHaveLength(1);
    expect(await invitationsFor(event.id)).toHaveLength(1);
  });

  it('M6 / MEM-05: a request for a member of another tenant creates no invitation and sends nothing (tenant isolation)', async () => {
    const ownerTenant = ids.next();
    const propertyId = ids.next();
    const mobile = mobileFor();
    const memberId = await invitedMember(ownerTenant, propertyId, mobile);
    const sender = new FakeInvitationSender();
    const dispatcher = buildDispatcher(workerDeps(db, kek, sender));
    const intruderTenant = ids.next();
    const event = requested({ tenantId: intruderTenant, propertyId, memberId });

    const out = await dispatcher.dispatch(event);

    expect(out.handled).toEqual([requestConsumer]);
    expect(sender.sent).toHaveLength(0);
    expect(await invitationsFor(event.id)).toHaveLength(0);
    const inbox = await db.superPool.query(
      `SELECT count(*)::int AS n FROM identity.inbox_event WHERE consumer = $1 AND event_id = $2 AND tenant_id = $3`,
      [requestConsumer, event.id, intruderTenant],
    );
    expect(inbox.rows[0].n).toBe(1);
    const otherTenant = await db.superPool.query(
      `SELECT count(*)::int AS n FROM identity.invitation WHERE tenant_id = $1 AND target_value = $2`,
      [ownerTenant, mobile],
    );
    expect(otherTenant.rows[0].n).toBe(0);
  });

  it('M6 / IAM-04: the invitation-created event links the member to its invitation once', async () => {
    const tenantId = ids.next();
    const propertyId = ids.next();
    const memberId = await invitedMember(tenantId, propertyId, mobileFor());
    const invitationId = ids.next();
    const dispatcher = buildDispatcher(workerDeps(db, kek));
    const event = invitationCreated({ tenantId, invitationId, role: 'CONSUMER', propertyId, correlationId: memberId });

    await dispatcher.dispatch(event);
    await dispatcher.dispatch(event);

    const m = await db.superPool.query(`SELECT invitation_id FROM residency.member WHERE id = $1`, [memberId]);
    expect(m.rows[0].invitation_id).toBe(invitationId);
    const inbox = await db.superPool.query(
      `SELECT count(*)::int AS n FROM residency.inbox_event WHERE consumer = $1 AND event_id = $2`,
      [linkConsumer, event.id],
    );
    expect(inbox.rows[0].n).toBe(1);
  });

  it('M6 / IAM-04: a staff invitation created event without a correlation links no member', async () => {
    const tenantId = ids.next();
    const propertyId = ids.next();
    const memberId = await invitedMember(tenantId, propertyId, mobileFor());
    const dispatcher = buildDispatcher(workerDeps(db, kek));
    const event = invitationCreated({
      tenantId,
      invitationId: ids.next(),
      role: 'TENANT_ADMIN',
      propertyId,
      correlationId: null,
    });

    await dispatcher.dispatch(event);

    const m = await db.superPool.query(`SELECT invitation_id FROM residency.member WHERE id = $1`, [memberId]);
    expect(m.rows[0].invitation_id).toBeNull();
  });
});
