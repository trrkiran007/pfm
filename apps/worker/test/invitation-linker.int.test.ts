import { UuidV7Generator, SystemClock } from '@propsquare/platform';
import type { EventEnvelope } from '@propsquare/contracts';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDispatcher } from '../src/composition/build';
import { startWorkerDb, type WorkerDb } from './support/db';

/**
 * ADR-0006 inbox consumer: `identity.invitation.accepted.v1` links the member created from the invitation to the
 * new user. Run through the real dispatcher, the real residency unit of work and the migrated database.
 */
let db: WorkerDb;
const ids = new UuidV7Generator();
const clock = new SystemClock();
const consumer = 'residency.invitation-accepted-linker';

beforeAll(async () => {
  db = await startWorkerDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const kek = randomBytes(32);

/** A member created from an invitation (MEM-05), inserted as the owner role would (no tenancy rows needed). */
async function invitedMember(
  invitationId: string,
  tenantId: string,
  propertyId: string,
  linkedTo: string | null = null,
) {
  const id = ids.next();
  await db.superPool.query(
    `INSERT INTO residency.member (id, tenant_id, property_id, name, mobile, preferred_language, notification_prefs,
                                   status, invitation_id, user_id, version)
     VALUES ($1, $2, $3, 'Invited Owner', $4, 'en', '{"email": true, "sms": false, "push": true}', $5, $6, $7, 1)`,
    [
      id,
      tenantId,
      propertyId,
      `+9197${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`,
      linkedTo ? 'active' : 'invited',
      invitationId,
      linkedTo,
    ],
  );
  return id;
}

/** A crafted relayed envelope exactly as the outbox relay delivers it. */
function accepted(opts: { tenantId: string; invitationId: string; userId: string; role?: string }): EventEnvelope {
  return {
    id: ids.next(),
    type: 'identity.invitation.accepted.v1',
    occurredAt: clock.now().toISOString(),
    tenantId: opts.tenantId,
    propertyId: null,
    aggregateId: opts.invitationId,
    payload: { userId: opts.userId, role: opts.role ?? 'CONSUMER' },
    traceparent: null,
  };
}

describe('ADR-0006 / IAM-04 residency inbox consumer for identity.invitation.accepted.v1', () => {
  it('ADR-0006: a redelivered envelope links the invited member once (inbox dedupe in the same transaction)', async () => {
    const dispatcher = buildDispatcher({ pool: db.appPool, kek, ids, clock });
    const tenantId = ids.next();
    const propertyId = ids.next();
    const invitationId = ids.next();
    const userId = ids.next();
    const memberId = await invitedMember(invitationId, tenantId, propertyId);
    const event = accepted({ tenantId, invitationId, userId });

    const first = await dispatcher.dispatch(event);
    const second = await dispatcher.dispatch(event);

    expect(first).toEqual({ handled: [consumer], unrouted: false });
    expect(second).toEqual({ handled: [consumer], unrouted: false });
    const member = await db.superPool.query(`SELECT user_id, status, version FROM residency.member WHERE id = $1`, [
      memberId,
    ]);
    expect(member.rows[0]).toEqual({ user_id: userId, status: 'active', version: 2 });
    const inbox = await db.superPool.query(
      `SELECT count(*)::int AS n FROM residency.inbox_event WHERE consumer = $1 AND event_id = $2`,
      [consumer, event.id],
    );
    expect(inbox.rows[0].n).toBe(1);
    const linked = await db.superPool.query(
      `SELECT count(*)::int AS n FROM audit.audit_log WHERE action = 'residency.member.linked' AND entity_id = $1`,
      [memberId],
    );
    expect(linked.rows[0].n).toBe(1);
  });

  it('ADR-0006: a member the synchronous link already bound to the same user is left unchanged, and the event is recorded', async () => {
    const dispatcher = buildDispatcher({ pool: db.appPool, kek, ids, clock });
    const tenantId = ids.next();
    const propertyId = ids.next();
    const invitationId = ids.next();
    const userId = ids.next();
    const memberId = await invitedMember(invitationId, tenantId, propertyId, userId);
    await dispatcher.dispatch(accepted({ tenantId, invitationId, userId }));
    const member = await db.superPool.query(`SELECT version FROM residency.member WHERE id = $1`, [memberId]);
    expect(member.rows[0].version).toBe(1);
  });

  it('M6 / IAM-04: a consumer acceptance that finds no member yet fails (retried, never marked done) and links once the member exists', async () => {
    const dispatcher = buildDispatcher({ pool: db.appPool, kek, ids, clock });
    const tenantId = ids.next();
    const propertyId = ids.next();
    const invitationId = ids.next();
    const userId = ids.next();
    const event = accepted({ tenantId, invitationId, userId });
    // Acceptance landed before the member was bound to the invitation: the link must not be silently dropped.
    await expect(dispatcher.dispatch(event)).rejects.toThrow(/No member is bound/);
    const inbox = await db.superPool.query(
      `SELECT count(*)::int AS n FROM residency.inbox_event WHERE consumer = $1 AND event_id = $2`,
      [consumer, event.id],
    );
    expect(inbox.rows[0].n).toBe(0);
    // The member is bound later (the invitation id is recorded); the retry links it.
    const memberId = await invitedMember(invitationId, tenantId, propertyId);
    await dispatcher.dispatch(event);
    const member = await db.superPool.query(`SELECT user_id, status FROM residency.member WHERE id = $1`, [memberId]);
    expect(member.rows[0]).toEqual({ user_id: userId, status: 'active' });
  });

  it('IAM-03: a staff invitation acceptance is not a consumer link and changes nothing', async () => {
    const dispatcher = buildDispatcher({ pool: db.appPool, kek, ids, clock });
    const tenantId = ids.next();
    const propertyId = ids.next();
    const invitationId = ids.next();
    const memberId = await invitedMember(invitationId, tenantId, propertyId);
    await dispatcher.dispatch(accepted({ tenantId, invitationId, userId: ids.next(), role: 'FRONT_DESK' }));
    const member = await db.superPool.query(`SELECT user_id, status FROM residency.member WHERE id = $1`, [memberId]);
    expect(member.rows[0]).toEqual({ user_id: null, status: 'invited' });
  });

  it('ADR-0006: a member already linked to another user makes the event fail (retried, then dead-lettered), not silently pass', async () => {
    const dispatcher = buildDispatcher({ pool: db.appPool, kek, ids, clock });
    const tenantId = ids.next();
    const propertyId = ids.next();
    const invitationId = ids.next();
    await invitedMember(invitationId, tenantId, propertyId, ids.next());
    await expect(dispatcher.dispatch(accepted({ tenantId, invitationId, userId: ids.next() }))).rejects.toThrow(
      /CONFLICT|already linked/,
    );
  });
});
