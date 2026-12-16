// I7 slice 9 contract-tester proposal (finding F1; COM-06, BR-COM-01, OQ-330, NFR-10). The consent adapter through the real store:
// - C04: two actions at the same instant in one transaction: the later id is the latest action (id DESC tie-break);
// - C05: two actions at the same instant in two transactions: the later transaction is the latest action (created_at DESC);
// - C11: a member's grant then revoke is not consented (every recipient kind honours the latest action);
// - F1 at the caller: RecordedWhatsAppConsent.consentedUsers composed with the real adapter answers user ids, for a user's own
//   consent and for a staff user's member consent in the property, and never for another tenant.
// Synthetic data only.
import { RecordedWhatsAppConsent } from '@propsquare/application-communications';
import { UuidV7Generator } from '@propsquare/platform';
import type { Clock } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgCommunicationsSettingsUnitOfWork } from '../src';
import { startDb, type TestDb } from './support/db';

let db: TestDb;
const ids = new UuidV7Generator();
const NOW = new Date('2026-12-15T04:30:00.000Z');
const clock: Clock = { now: () => NOW };
const KEK = Buffer.alloc(32, 9);
const TENANT = ids.next();
const OTHER_TENANT = ids.next();
const PROPERTY = ids.next();

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const uow = () => new PgCommunicationsSettingsUnitOfWork({ pool: db.appPool, kek: KEK, ids, clock });
type Tx = Parameters<Parameters<PgCommunicationsSettingsUnitOfWork['run']>[1]>[0];
const run = <T>(tenantId: string, propertyId: string | null, fn: (tx: Tx) => Promise<T>) =>
  uow().run({ tenantId, propertyId, userId: null }, fn as never) as Promise<T>;
type Ref = { kind: 'user' | 'member'; id: string };
const record = (tx: Tx, recipient: Ref, action: 'granted' | 'revoked', at: string) =>
  tx.consent.append({
    id: ids.next(),
    recipient,
    propertyId: recipient.kind === 'member' ? PROPERTY : null,
    channel: 'whatsapp',
    action,
    at: new Date(at),
    source: 'me_preferences',
  });

describe('F1 / OQ-330 consented() answers the latest action per recipient, by id, for every kind', () => {
  it('OQ-330 / NFR-10: a grant then a revoke at the same instant in one transaction is not consented (the later id wins)', async () => {
    const user = { kind: 'user' as const, id: ids.next() };
    const member = { kind: 'member' as const, id: ids.next() };
    const out = await run(TENANT, PROPERTY, async (tx) => {
      for (const r of [user, member]) {
        await record(tx, r, 'granted', '2026-12-10T00:00:00Z');
        await record(tx, r, 'revoked', '2026-12-10T00:00:00Z');
      }
      return tx.consent.consented([user, member], 'whatsapp');
    });
    expect([...out]).toEqual([]);
  });

  it('OQ-330 / NFR-10: a revoke recorded later at the same instant (another transaction) wins over the earlier grant', async () => {
    const member = { kind: 'member' as const, id: ids.next() };
    await run(TENANT, PROPERTY, (tx) => record(tx, member, 'granted', '2026-12-11T00:00:00Z'));
    // A later transaction: a different created_at, the same consented_at (a simulated or coarse clock).
    await new Promise((r) => setTimeout(r, 20));
    await run(TENANT, PROPERTY, (tx) => record(tx, member, 'revoked', '2026-12-11T00:00:00Z'));
    const out = await run(TENANT, PROPERTY, (tx) => tx.consent.consented([member], 'whatsapp'));
    expect(out.has(member.id)).toBe(false);
  });

  it('BR-COM-01: a member who granted then revoked is not consented; a member who revoked then granted is', async () => {
    const off = { kind: 'member' as const, id: ids.next() };
    const on = { kind: 'member' as const, id: ids.next() };
    const out = await run(TENANT, PROPERTY, async (tx) => {
      await record(tx, off, 'granted', '2026-12-01T00:00:00Z');
      await record(tx, off, 'revoked', '2026-12-02T00:00:00Z');
      await record(tx, on, 'revoked', '2026-12-01T00:00:00Z');
      await record(tx, on, 'granted', '2026-12-02T00:00:00Z');
      return tx.consent.consented([off, on], 'whatsapp');
    });
    expect([...out]).toEqual([on.id]);
  });
});

describe('F1 at the caller: RecordedWhatsAppConsent.consentedUsers on the real adapter answers user ids', () => {
  it('OQ-330 / R14 m4: a user’s own consent and a staff user’s member consent both count; a third user and another tenant do not', async () => {
    const own = ids.next();
    const viaMember = ids.next();
    const none = ids.next();
    const memberOfViaMember = ids.next();
    await run(TENANT, PROPERTY, async (tx) => {
      await record(tx, { kind: 'user', id: own }, 'granted', '2026-12-12T00:00:00Z');
      await record(tx, { kind: 'member', id: memberOfViaMember }, 'granted', '2026-12-12T00:00:00Z');
    });
    const consent = new RecordedWhatsAppConsent({
      uow: uow(),
      members: {
        memberIdForUser: async ({ userId }: { userId: string }) => (userId === viaMember ? memberOfViaMember : null),
        memberIdsForUsers: async ({ userIds }: { userIds: readonly string[] }) =>
          new Map(userIds.filter((u) => u === viaMember).map((u) => [u, memberOfViaMember] as const)),
      },
    } as never);
    expect([...(await consent.consentedUsers(TENANT, [own, viaMember, none], PROPERTY))].sort()).toEqual(
      [own, viaMember].sort(),
    );
    // Without the property only the user's own consent counts.
    expect([...(await consent.consentedUsers(TENANT, [own, viaMember, none], null))]).toEqual([own]);
    // NFR-08: another tenant's read sees nothing.
    expect([...(await consent.consentedUsers(OTHER_TENANT, [own, viaMember], PROPERTY))]).toEqual([]);
    expect(await consent.hasConsent(TENANT, viaMember, PROPERTY)).toBe(true);
    expect(await consent.hasConsent(TENANT, none, PROPERTY)).toBe(false);
  });
});
