import type { CollectingEntityRow } from '@propsquare/application-receivables';
import { UuidV7Generator } from '@propsquare/platform';
import type { LocalDate } from '@propsquare/shared-kernel';
import { inspect } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDb, type TestDb } from './support/db';
import { makeWorld } from './support/world';

/**
 * RWA-01 / CLAUDE.md section 10: an unexpected database error is logged as it is thrown, so it never carries the
 * statement's parameters or the failing row (names, registration, account digits, sealed bytes).
 */
let db: TestDb;
const ids = new UuidV7Generator();
beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

describe('RWA-01 database errors carry no data', () => {
  it('RWA-01: a refused write names only the SQLSTATE and the constraint', async () => {
    const w = makeWorld(db, '2026-11-22T15:00:00');
    const propertyId = w.property();
    const row: CollectingEntityRow = {
      id: ids.next(),
      tenantId: w.tenant,
      propertyId,
      legalName: 'Redaction Marker Trust',
      taxRegistration: '09MARKR1234M1Z5',
      effectiveFrom: '2026-06-01' as LocalDate,
      effectiveTo: '2026-05-01' as LocalDate, // refused by the CHECK
      cancelledAt: null,
      accountLast4: '8642',
      sealed: { kekVersion: 1, wrappedDek: Uint8Array.of(1), sealed: Uint8Array.from(Buffer.from('SEALED-MARKER')) },
      version: 1,
    };
    const error = await w.deps.uow
      .run({ tenantId: w.tenant, propertyId }, (tx) => tx.entities.insert(row))
      .then(
        () => null,
        (e: unknown) => e as Error,
      );
    expect(error?.message).toMatch(/23514/);
    const logged = inspect(error, { depth: 10, showHidden: true }) + JSON.stringify(error);
    for (const value of ['Redaction Marker Trust', '09MARKR1234M1Z5', '8642', 'SEALED-MARKER'])
      expect(logged, value).not.toContain(value);
  });
});
