// I7 exit fix pass (owner rulings R67 T-m3 and R68 S-M1; NFR-08, ADR-0004): the invitation token hash changes only inside its own
// tenant (migration 0146), and invitation issuances are recorded and counted under the tenant's RLS (migration 0147).
// Synthetic data only (example.test addresses).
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
const clock = new FixedClock(new Date('2026-12-16T10:00:00Z'));
const NOW = clock.now();
const A = ids.next();
const B = ids.next();
const P = ids.next();
const U1 = ids.next();
const U2 = ids.next();

beforeAll(async () => {
  db = await startDb();
  uow = new PgIdentityUnitOfWork({ pool: db.appPool, kek: randomBytes(32), ids, clock });
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const inTenant = <T>(tenantId: string | null, fn: (tx: IdentityTx) => Promise<T>) => uow.run({ tenantId }, fn);

/** Raw SQL as ps_app inside one transaction with the given tenant context (or none); rolled back. */
async function asApp(tenantId: string | null, text: string, values: unknown[]) {
  const c = await db.appPool.connect();
  try {
    await c.query('BEGIN');
    if (tenantId) await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    return await c.query(text, values);
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    c.release();
  }
}

describe('R67 / T-m3 @isolation the invitation token hash is changed only within its tenant (migration 0146)', () => {
  it('T-m3: ps_app with tenant B context, or none, cannot change tenant A’s token hash; the share path in A still works', async () => {
    const inv = newInvitation(ids.next(), A, { kind: 'mobile', value: '+15550001234' }, 'CONSUMER', [P], U1, NOW, 7);
    await inTenant(A, async (tx) => {
      await tx.invitations.insert(inv, `tm3-${inv.id}`.padEnd(64, '0'));
      await tx.invitations.markAwaitingInPerson(inv.id, NOW);
    });
    const forged = 'f'.repeat(64);
    for (const ctx of [B, null]) {
      await expect(
        asApp(ctx, `UPDATE identity.invitation_token SET token_hash = $1 WHERE invitation_id = $2`, [forged, inv.id]),
      ).rejects.toMatchObject({ code: '42501' });
    }
    const stored = await db.superPool.query(
      `SELECT token_hash FROM identity.invitation_token WHERE invitation_id = $1`,
      [inv.id],
    );
    expect(stored.rows[0].token_hash).toBe(`tm3-${inv.id}`.padEnd(64, '0'));
    expect(
      await inTenant(A, (tx) => tx.invitations.replaceToken(inv.id, `tm3-new-${inv.id}`.padEnd(64, '0'), NOW)),
    ).toBe(true);
    const after = await db.superPool.query(
      `SELECT token_hash FROM identity.invitation_token WHERE invitation_id = $1`,
      [inv.id],
    );
    expect(after.rows[0].token_hash).toBe(`tm3-new-${inv.id}`.padEnd(64, '0'));
  });
});

describe('R68 / S-M1 @isolation invitation issuances are counted per user and per tenant under RLS (migration 0147)', () => {
  const at = (minutesAgo: number) => new Date(NOW.getTime() - minutesAgo * 60_000);
  const rec = (tenant: string, by: string, kind: 'created' | 'shared' | 'refused', when: Date) =>
    inTenant(tenant, async (tx) => {
      await tx.issuances.lockTenant();
      await tx.issuances.record({
        id: ids.next(),
        invitationId: kind === 'refused' ? null : ids.next(),
        issuedBy: by,
        kind,
        at: when,
      });
    });

  it('R68: the counts cover the window only, split by user; refusals are counted apart; another tenant sees nothing', async () => {
    await rec(A, U1, 'created', at(10));
    await rec(A, U1, 'shared', at(20));
    await rec(A, U2, 'created', at(30));
    await rec(A, U1, 'created', at(90));
    await rec(A, U1, 'refused', at(5));
    await rec(B, U1, 'created', at(5));
    const since = at(60);
    expect(await inTenant(A, (tx) => tx.issuances.countSince(U1, since))).toEqual({
      byUser: 2,
      byTenant: 3,
      refused: 1,
    });
    expect(await inTenant(B, (tx) => tx.issuances.countSince(U1, since))).toEqual({
      byUser: 1,
      byTenant: 1,
      refused: 0,
    });
    expect(await inTenant(null, (tx) => tx.issuances.countSince(U1, since))).toEqual({
      byUser: 0,
      byTenant: 0,
      refused: 0,
    });
  });

  it('R68: a row for another tenant cannot be written; ps_app may neither update nor delete issuances', async () => {
    await expect(
      asApp(
        B,
        `INSERT INTO identity.invitation_issuance (id, tenant_id, invitation_id, issued_by, kind, issued_at)
         VALUES ($1, $2, $3, $4, 'created', now())`,
        [ids.next(), A, ids.next(), U1],
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(asApp(A, `UPDATE identity.invitation_issuance SET kind = 'shared'`, [])).rejects.toMatchObject({
      code: '42501',
    });
    await expect(asApp(A, `DELETE FROM identity.invitation_issuance`, [])).rejects.toMatchObject({ code: '42501' });
  });
});
