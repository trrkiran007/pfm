// I7 slice 9 contract-tester proposal (OQ-396, R34, NFR-08): the new repository read deliveriesOf had no repository test. It answers
// the recorded delivery state of the given invitations in one read, nothing for an unrecorded (sent) one, nothing for no ids, and
// nothing for another tenant's ids or with no tenant context (RLS fails closed). Synthetic data only (mobiles outside the
// Indian range).
import type { IdentityTx } from '@propsquare/application-identity';
import { newInvitation } from '@propsquare/domain-identity';
import { UuidV7Generator } from '@propsquare/platform';
import { FixedClock } from '@propsquare/shared-kernel';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgIdentityUnitOfWork } from '../src';
import { startDb, type TestDb } from './support/db';

let db: TestDb;
let uow: PgIdentityUnitOfWork;
const ids = new UuidV7Generator();
const clock = new FixedClock(new Date('2026-12-15T10:00:00Z'));
const NOW = clock.now();
const T1 = ids.next();
const T2 = ids.next();
const P1 = ids.next();

beforeAll(async () => {
  db = await startDb();
  uow = new PgIdentityUnitOfWork({ pool: db.appPool, kek: randomBytes(32), ids, clock });
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const inTenant = <T>(tenantId: string | null, fn: (tx: IdentityTx) => Promise<T>) => uow.run({ tenantId }, fn);
let serial = 0;
const mobile = () => ({ kind: 'mobile', value: `+91000000${String(++serial).padStart(4, '0')}` }) as const;

describe('OQ-396 (R34) deliveriesOf: one read of the recorded delivery states', () => {
  it('OQ-396: awaiting and shared are answered; a sent (unrecorded) invitation is absent; no ids is an empty map', async () => {
    const awaiting = newInvitation(ids.next(), T1, mobile(), 'CONSUMER', [P1], null, NOW, 7);
    const shared = newInvitation(ids.next(), T1, mobile(), 'CONSUMER', [P1], null, NOW, 7);
    const sent = newInvitation(
      ids.next(),
      T1,
      { kind: 'email', value: `ct-${ids.next()}@example.test` },
      'AUDITOR',
      [P1],
      null,
      NOW,
      7,
    );
    await inTenant(T1, async (tx) => {
      await tx.invitations.insert(awaiting, `ct-a-${awaiting.id}`.padEnd(64, '0'));
      await tx.invitations.insert(shared, `ct-s-${shared.id}`.padEnd(64, '0'));
      await tx.invitations.insert(sent, `ct-e-${sent.id}`.padEnd(64, '0'));
      await tx.invitations.markAwaitingInPerson(awaiting.id, NOW);
      await tx.invitations.markAwaitingInPerson(shared.id, NOW);
      expect(await tx.invitations.replaceToken(shared.id, `ct-r-${shared.id}`.padEnd(64, '0'), NOW)).toBe(true);
    });
    const got = await inTenant(T1, (tx) => tx.invitations.deliveriesOf([awaiting.id, shared.id, sent.id, ids.next()]));
    expect(Object.fromEntries(got)).toEqual({ [awaiting.id]: 'awaiting_in_person', [shared.id]: 'shared_in_person' });
    expect((await inTenant(T1, (tx) => tx.invitations.deliveriesOf([]))).size).toBe(0);
    // Only the asked ids are answered (the read is keyed, not the tenant's whole set).
    expect([...(await inTenant(T1, (tx) => tx.invitations.deliveriesOf([shared.id]))).keys()]).toEqual([shared.id]);
  });

  it('@isolation NFR-08: another tenant, or no tenant context, reads nothing for these ids (RLS fails closed)', async () => {
    const inv = newInvitation(ids.next(), T1, mobile(), 'CONSUMER', [P1], null, NOW, 7);
    await inTenant(T1, async (tx) => {
      await tx.invitations.insert(inv, `ct-i-${inv.id}`.padEnd(64, '0'));
      await tx.invitations.markAwaitingInPerson(inv.id, NOW);
    });
    expect((await inTenant(T2, (tx) => tx.invitations.deliveriesOf([inv.id]))).size).toBe(0);
    expect((await inTenant(null, (tx) => tx.invitations.deliveriesOf([inv.id]))).size).toBe(0);
    expect((await inTenant(T1, (tx) => tx.invitations.deliveriesOf([inv.id]))).get(inv.id)).toBe('awaiting_in_person');
  });
});
