import { CONSENT_PORT_CASES } from '@propsquare/application-communications';
import { UuidV7Generator } from '@propsquare/platform';
import type { Clock } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgCommunicationsSettingsUnitOfWork } from '../src';
import { startDb, type TestDb } from './support/db';

/**
 * I7 slice 9 fix pass (owner ruling R64 M2.3; finding F1; COM-06, BR-COM-01, OQ-330): the ChannelConsentRepository contract on
 * PgChannelConsentRepository, the same cases (CONSENT_PORT_CASES) the application's in-memory fake runs in settings.test.ts, so
 * the fake and the store cannot drift apart again (F1: the store answered `kind:id` keys while every caller looked up ids).
 * Each case runs under a fresh tenant. Synthetic data only.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const NOW = new Date('2026-12-15T04:30:00.000Z');
const clock: Clock = { now: () => NOW };
const KEK = Buffer.alloc(32, 9);

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

describe('R64 M2.3 / F1 / OQ-330 the ChannelConsentRepository contract on PgChannelConsentRepository', () => {
  for (const c of CONSENT_PORT_CASES)
    it(`OQ-330: ${c.name}`, async () => {
      const [tenantId, propertyId] = [ids.next(), ids.next()];
      const refs = new Map(Object.entries(c.recipients).map(([n, kind]) => [n, { kind, id: ids.next() }] as const));
      const uow = new PgCommunicationsSettingsUnitOfWork({ pool: db.appPool, kek: KEK, ids, clock });
      const out = await uow.run({ tenantId, propertyId, userId: null }, async (tx) => {
        let at = 0;
        for (const [n, action] of c.actions) {
          const recipient = refs.get(n)!;
          await tx.consent.append({
            id: ids.next(),
            recipient,
            propertyId: recipient.kind === 'member' ? propertyId : null,
            channel: 'whatsapp',
            action,
            at: new Date(Date.UTC(2026, 11, 10, 0, 0, at++)),
            source: 'me_preferences',
          });
        }
        return tx.consent.consented(
          c.ask.map((n) => refs.get(n)!),
          'whatsapp',
        );
      });
      expect([...out].sort()).toEqual(c.consented.map((n) => refs.get(n)!.id).sort());
    });
});
