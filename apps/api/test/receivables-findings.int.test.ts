import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { buildWorld, createProperty, freshToken, type TenantWorld } from './support/world';

/** Defects found in the second fix pass of I4 slice 1, each over HTTP and real PostgreSQL. */
let h: Harness;
let a: TenantWorld;
let token: string;

beforeAll(async () => {
  h = await startHarness();
  a = (await buildWorld(h)).alpha;
  token = a.admin.accessToken;
}, 300_000);
afterAll(async () => {
  h?.clock.reset();
  await h?.close();
});

async function at(istIso: string): Promise<void> {
  h.clock.advanceMs(Date.parse(`${istIso}+05:30`) - h.clock.now().getTime());
  token = await freshToken(h, a.admin);
}
const bank = {
  accountHolderName: 'Findings Trust',
  accountNumber: '600700800900',
  ifsc: 'TEST0000001',
  bankName: 'Synthetic Test Bank',
};
let serial = 0;
const registration = () => `23FINDS${String(++serial).padStart(4, '0')}F1Z5`;
const property = () => createProperty(h, token, `Findings ${h.ids.next()}`);
const create = (p: string, over: Record<string, unknown> = {}) =>
  h.req('post', `/properties/${p}/collecting-entities`, {
    token,
    body: { legalName: 'Findings Trust', taxRegistration: registration(), bank, ...over },
    headers: { 'Idempotency-Key': `findings-key-${h.ids.next()}` },
  });

describe('RWA-01 the start date of an entity that has an end', () => {
  it.each(['2026-11-21', '2026-12-01'])(
    'RWA-01: moved to %s, on or after the end 2026-11-21, it is 400 VALIDATION_FAILED, never a 500',
    async (date) => {
      await at('2026-11-20T12:00:00');
      const p = await property();
      const first = await create(p, { effectiveFrom: '2026-04-01' });
      const change = await create(p, { replacesEntityId: first.body.id, replacesVersion: 1 });
      expect(change.body.effectiveFrom).toBe('2026-11-21');
      await at('2026-12-10T12:00:00');
      const res = await h.patch(`/properties/${p}/collecting-entities/${first.body.id}`, token, {
        version: 2,
        effectiveFrom: date,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(400);
      expect(res.body.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'effectiveFrom' }] });
    },
  );
});
