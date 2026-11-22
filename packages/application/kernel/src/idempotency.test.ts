import { describe, expect, it } from 'vitest';
import {
  idempotentWrite,
  type IdempotencyClaim,
  type IdempotencyDecision,
  type IdempotencyLedger,
} from './idempotency';

const TENANT = '0193a1c2-7b4e-7c1d-9f00-0000000000a1';
const ACTOR = '0193a1c2-7b4e-7c1d-9f00-0000000000c1';
const claim: IdempotencyClaim = {
  key: 'booking-create-0001',
  tenantId: TENANT,
  actorId: ACTOR,
  requestHash: 'hash-1',
  now: new Date('2026-11-22T10:00:00Z'),
};

/** In-memory ledger with the same contract as the platform ledger; unit tests of the mechanism only. */
function memoryLedger() {
  const rows = new Map<string, { hash: string; status: number; body: unknown } | 'open'>();
  const ledger: IdempotencyLedger = {
    async claim(c): Promise<IdempotencyDecision> {
      const row = rows.get(c.key);
      if (row === undefined) {
        rows.set(c.key, 'open');
        return { kind: 'proceed' };
      }
      if (row === 'open') throw new Error('in progress');
      return { kind: 'replay', status: row.status, body: row.body };
    },
    async complete(c, response) {
      rows.set(c.key, { hash: c.requestHash, status: response.status, body: response.body });
    },
  };
  return { ledger, rows };
}

describe('ADR-0007 idempotent write mechanism (application kernel)', () => {
  it('ADR-0007: Given a new key, When the write runs, Then the effect runs once and its response is stored', async () => {
    const { ledger, rows } = memoryLedger();
    let effects = 0;
    const result = await idempotentWrite(ledger, claim, async () => {
      effects += 1;
      return { status: 201, body: { id: 'b1' } };
    });
    expect(result).toEqual({ status: 201, body: { id: 'b1' }, replayed: false });
    expect(effects).toBe(1);
    expect(rows.get(claim.key)).toEqual({ hash: 'hash-1', status: 201, body: { id: 'b1' } });
  });

  it('ADR-0007: Given a completed key, When the same write repeats, Then the first response is replayed and the effect does not run', async () => {
    const { ledger } = memoryLedger();
    await idempotentWrite(ledger, claim, async () => ({ status: 201, body: { id: 'b1' } }));
    let effects = 0;
    const again = await idempotentWrite(ledger, claim, async () => {
      effects += 1;
      return { status: 201, body: { id: 'other' } };
    });
    expect(again).toEqual({ status: 201, body: { id: 'b1' }, replayed: true });
    expect(effects).toBe(0);
  });

  it('ADR-0007: Given an effect that fails, When it throws, Then no response is stored so a retry may proceed', async () => {
    const { ledger, rows } = memoryLedger();
    await expect(
      idempotentWrite(ledger, claim, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(rows.get(claim.key)).toBe('open');
  });
});
