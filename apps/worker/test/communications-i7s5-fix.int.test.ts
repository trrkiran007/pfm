import type { EventEnvelope } from '@propsquare/contracts';
import { FakeEmailChannel } from '@propsquare/infrastructure-communications';
import { FakeInvitationSender, type InvitationSender } from '@propsquare/infrastructure-identity';
import { SystemClock, UuidV7Generator } from '@propsquare/platform';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDispatcher, secretMessageInvitationSender, type WorkerDeps } from '../src/composition/build';
import { startWorkerDb, type WorkerDb } from './support/db';
import { workerDeps } from './support/deps';

/**
 * I7 slice 5 fix pass in the worker (owner rulings R32 M1 / OQ-391, m7, R34 M5): the member invitation consumer with the worker's
 * SecretMessageCommand sender. A member with an email is invited by email; a mobile-only member's invitation is never sent and
 * awaits an in-person share. A claim held by a crashed attempt (inside its lease) is retryable, never a duplicate: the invitation
 * is not marked sent until a later attempt, after the lease, sends it. Each row stores the destination key version. Synthetic data.
 */
let db: WorkerDb;
const ids = new UuidV7Generator();
const clock = new SystemClock();
const kek = randomBytes(32);
const requestType = 'residency.member.invitation-requested.v1';

beforeAll(async () => {
  db = await startWorkerDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

let serial = 0;
const mobile = () => `+9196${String(Date.now() % 1_000_000).padStart(6, '0')}${String(++serial).padStart(2, '0')}`;

async function member(tenantId: string, propertyId: string, contact: { mobile?: string; email?: string }) {
  const id = ids.next();
  await db.superPool.query(
    `INSERT INTO residency.member (id, tenant_id, property_id, name, mobile, email, preferred_language, notification_prefs,
                                   status, version)
     VALUES ($1, $2, $3, 'Invited Resident', $4, $5, 'en', '{"email": true, "sms": false, "push": true}', 'invited', 1)`,
    [id, tenantId, propertyId, contact.mobile ?? null, contact.email ?? null],
  );
  return id;
}

const requested = (tenantId: string, propertyId: string, memberId: string): EventEnvelope => ({
  id: ids.next(),
  type: requestType,
  occurredAt: clock.now().toISOString(),
  tenantId,
  propertyId,
  aggregateId: memberId,
  payload: { memberId, invitedByUserId: ids.next(), requestId: ids.next() },
  traceparent: null,
});

const invitationOf = async (eventId: string) =>
  (
    await db.superPool.query<{ id: string; target_kind: string; sent_at: Date | null; delivery_status: string | null }>(
      `SELECT id, target_kind, sent_at, delivery_status FROM identity.invitation WHERE source_event_id = $1`,
      [eventId],
    )
  ).rows;

function world(keyVersion = 1) {
  const email = new FakeEmailChannel();
  const inPerson = new FakeInvitationSender();
  let bound: InvitationSender | null = null;
  const late: InvitationSender = { send: (i) => bound!.send(i) };
  const deps: WorkerDeps = {
    ...workerDeps(db, kek, late),
    messaging: { email },
    destinationKey: { key: Buffer.alloc(32, 8), version: keyVersion },
  };
  bound = secretMessageInvitationSender(deps, { inPerson, tenantName: async () => 'Synthetic Estates' });
  return { dispatcher: buildDispatcher(deps), email, inPerson };
}

describe('R34 (M5) the member invitation channel', () => {
  it('R34: a mobile-only member’s invitation is never sent: awaiting_in_person, sent_at null, nothing emailed', async () => {
    const [t, p] = [ids.next(), ids.next()];
    const { dispatcher, email, inPerson } = world();
    const ev = requested(t, p, await member(t, p, { mobile: mobile() }));
    await dispatcher.dispatch(ev);
    expect(await invitationOf(ev.id)).toMatchObject([
      { target_kind: 'mobile', sent_at: null, delivery_status: 'awaiting_in_person' },
    ]);
    expect(email.sent).toEqual([]);
    expect(inPerson.sent).toHaveLength(1);
  });

  it('R34: a member with a mobile and an email is invited by email (sent, its row with the key version, m7)', async () => {
    const [t, p] = [ids.next(), ids.next()];
    const { dispatcher, email } = world(3);
    const to = `member.${ids.next().slice(-8)}@example.test`;
    const ev = requested(t, p, await member(t, p, { mobile: mobile(), email: to }));
    await dispatcher.dispatch(ev);
    const [inv] = await invitationOf(ev.id);
    expect(inv).toMatchObject({ target_kind: 'email', delivery_status: null });
    expect(inv!.sent_at).not.toBeNull();
    expect(email.sent.map((m) => m.to)).toEqual([to]);
    expect(email.sent[0]!.text).toContain('/invite#token=');
    const rows = await db.superPool.query(
      `SELECT hmac_key_version FROM communications.secret_message WHERE source_id = $1`,
      [inv!.id],
    );
    expect(rows.rows).toEqual([{ hmac_key_version: 3 }]);
  });
});

describe('OQ-391 (R32 M1) a crash inside the lease', () => {
  it('OQ-391: a claim held inside its lease is retried, never treated as sent; after the lease the invitation is sent and only then marked', async () => {
    const [t, p] = [ids.next(), ids.next()];
    const { dispatcher, email } = world();
    const to = `lease.${ids.next().slice(-8)}@example.test`;
    const ev = requested(t, p, await member(t, p, { email: to }));
    email.failNext('transient');
    await expect(dispatcher.dispatch(ev)).rejects.toThrow();
    const [inv] = await invitationOf(ev.id);
    expect(inv!.sent_at).toBeNull();
    // A crashed attempt: the row is `sending` inside a live lease.
    await db.superPool.query(
      `UPDATE communications.secret_message SET status = 'sending', claimed_until = now() + interval '1 hour', failure_code = NULL
        WHERE source_id = $1`,
      [inv!.id],
    );
    const before = email.sent.length;
    await expect(dispatcher.dispatch(ev)).rejects.toThrow(/in_progress/);
    expect((await invitationOf(ev.id))[0]!.sent_at).toBeNull();
    expect(email.sent.length).toBe(before);
    // The lease expires: the retry claims it, sends, and marks the invitation sent.
    await db.superPool.query(
      `UPDATE communications.secret_message SET claimed_until = now() - interval '1 second' WHERE source_id = $1`,
      [inv!.id],
    );
    await dispatcher.dispatch(ev);
    expect((await invitationOf(ev.id))[0]!.sent_at).not.toBeNull();
    expect(email.sent.slice(before).map((m) => m.to)).toEqual([to]);
  });
});
