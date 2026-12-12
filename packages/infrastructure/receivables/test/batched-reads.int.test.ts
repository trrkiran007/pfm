import { createHash } from 'node:crypto';
import {
  OpeningService,
  createNoticeDisplayQueries,
  postInvoices,
  type PostingContext,
} from '@propsquare/application-receivables';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgReceivablesUnitOfWork } from '../src/unit-of-work';
import { AUDIT_KEY, makeWorld, value, type TestWorld } from './support/world';
import { startDb, type TestDb } from './support/db';

/**
 * L4 / M1 (I4 S3 fix2): the batched reads issue one statement per call, however many accounts they name. The mechanism is a
 * recording wrapper around the pool: every client it hands out logs the text of each statement before the real client runs
 * it, so the count is the number of statements PostgreSQL receives, with no change to production code.
 */
let db: TestDb;
const log: string[] = [];

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

type Method = (...args: unknown[]) => unknown;

/** A pool whose clients record the text of every statement they run; everything else passes through unchanged. */
function recordingPool<T extends object>(pool: T): T {
  const wrapClient = (client: object): object =>
    new Proxy(client, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop === 'query' && typeof value === 'function') {
          return (...args: unknown[]) => {
            const first = args[0];
            log.push(typeof first === 'string' ? first : String((first as { text?: unknown }).text ?? ''));
            return (value as Method).apply(target, args);
          };
        }
        return typeof value === 'function' ? (value as Method).bind(target) : value;
      },
    });
  return new Proxy(pool, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop === 'connect' && typeof value === 'function')
        return async (...args: unknown[]) => wrapClient((await (value as Method).apply(target, args)) as object);
      return typeof value === 'function' ? (value as Method).bind(target) : value;
    },
  });
}

/** The world of one test: its own tenant and clock, with the recording pool under the production unit of work. */
function recordingWorld(): TestWorld {
  const w = makeWorld(db, '2026-11-23T10:00:00');
  Object.assign(w.deps, {
    uow: new PgReceivablesUnitOfWork({
      pool: recordingPool(db.appPool),
      kek: AUDIT_KEY,
      ids: w.deps.ids,
      clock: w.deps.clock,
    }),
  });
  return w;
}

/** A vacant unit of the property, known to the stub parties (the cross-context read the posting makes). */
function addUnit(w: TestWorld, property: string): string {
  const id = w.deps.ids.next();
  w.parties.unitRows.push({ tenantId: w.tenant, propertyId: property, id, status: 'vacant' });
  return id;
}

/** The keyed fingerprint of a file is 64 lower-case hex digits (the table's CHECK). */
const fingerprint = (seed: string) => createHash('sha256').update(seed).digest('hex');

const csvOf = (rows: readonly (readonly string[])[]) =>
  ['kind,unitId,memberId,amountMinor,date', ...rows.map((r) => r.join(','))].join('\r\n') + '\r\n';

/** The advance-loop read of the opening import: accounts by id, FOR UPDATE (one statement, however many accounts). */
const ADVANCE_LOOP_READ = /AND id = ANY\(\$3::uuid\[\]\)\s+ORDER BY id FOR UPDATE/;
/** Every row-locking read of billable_account (lockParties and the advance loop): it must not grow with the account count. */
const LOCKING_ACCOUNT_SELECT = (s: string) =>
  /^\s*SELECT\b/.test(s) && /FROM receivables\.billable_account\b/.test(s) && /FOR UPDATE/.test(s);
/** The posting's lots of every locked account (one statement for the id list). */
const POSTING_LOTS_READ = /FROM receivables\.advance_credit l\b/;

describe('L4 / M1 (I4 S3 fix2): a batched read issues one statement per call, whatever the number of accounts', () => {
  it('L4: an opening commit of advances reads its accounts for the advance loop in one statement at 1, 3 and 6 accounts', async () => {
    const w = recordingWorld();
    const opening = new OpeningService(w.deps);
    const counts: number[] = [];
    const locking: number[] = [];
    for (const n of [1, 3, 6]) {
      const property = w.property();
      value(await w.create(property));
      const rows = Array.from({ length: n }, () => {
        const unit = addUnit(w, property);
        return ['advance', unit, '', '100', '2026-01-15'];
      });
      log.length = 0;
      const res = await opening.importFile(
        w.admin,
        property,
        csvOf(rows),
        { dryRun: false },
        { fileHash: fingerprint(`hash-${n}`), idem: { key: `imp-${n}-${w.deps.ids.next()}`, requestHash: 'req' } },
        w.meta,
      );
      expect(res.ok, JSON.stringify(res)).toBe(true);
      expect(log.length).toBeGreaterThan(0);
      counts.push(log.filter((s) => ADVANCE_LOOP_READ.test(s)).length);
      locking.push(log.filter(LOCKING_ACCOUNT_SELECT).length);
    }
    expect(counts).toEqual([1, 1, 1]);
    // The row-locking account reads (lockParties and the advance loop) do not grow with the number of accounts.
    expect(locking).toEqual([2, 2, 2]);
  });

  it('L4: a posting of drafts on 1, 3 and 6 accounts reads the lots of every account in one statement', async () => {
    const w = recordingWorld();
    const opening = new OpeningService(w.deps);
    const counts: number[] = [];
    for (const n of [1, 3, 6]) {
      const property = w.property();
      value(await w.create(property));
      const units = Array.from({ length: n }, () => addUnit(w, property));
      // Each account holds a lot, so the posting has lots to read for every account it locks.
      const imported = await opening.importFile(
        w.admin,
        property,
        csvOf(units.map((u) => ['advance', u, '', '500', '2026-01-15'])),
        { dryRun: false },
        { fileHash: fingerprint(`lots-${n}`), idem: { key: `lots-${n}-${w.deps.ids.next()}`, requestHash: 'req' } },
        w.meta,
      );
      expect(imported.ok, JSON.stringify(imported)).toBe(true);
      const ctx: PostingContext = {
        tenantId: w.tenant,
        propertyId: property,
        timezone: 'Asia/Kolkata',
        actor: w.admin,
        meta: w.meta,
        ids: w.deps.ids,
        clock: w.deps.clock,
      };
      const drafts = units.map((unitId) => ({
        party: { kind: 'unit' as const, id: unitId },
        lines: [{ description: 'Maintenance', hsnSac: null, taxRateBp: 0n, amountMinor: 100n }],
        billTo: null,
      }));
      log.length = 0;
      await w.deps.uow.run({ tenantId: w.tenant, propertyId: property, userId: w.admin.userId }, (tx) =>
        postInvoices(tx, ctx, drafts),
      );
      expect(log.length).toBeGreaterThan(0);
      counts.push(log.filter((s) => POSTING_LOTS_READ.test(s)).length);
    }
    expect(counts).toEqual([1, 1, 1]);
  });
});

describe('R25 m1 / R22 the notice display reads are batched and unlocked', () => {
  it('R25 m1: the invoices of a notice batch are read in one statement with no row lock, at 1, 3 and 6 invoices', async () => {
    const w = recordingWorld();
    const counts: number[] = [];
    for (const n of [1, 3, 6]) {
      const property = w.property();
      value(await w.create(property));
      const units = Array.from({ length: n }, () => addUnit(w, property));
      const ctx: PostingContext = {
        tenantId: w.tenant,
        propertyId: property,
        timezone: 'Asia/Kolkata',
        actor: w.admin,
        meta: w.meta,
        ids: w.deps.ids,
        clock: w.deps.clock,
      };
      const posted = await w.deps.uow.run({ tenantId: w.tenant, propertyId: property, userId: w.admin.userId }, (tx) =>
        postInvoices(
          tx,
          ctx,
          units.map((unitId) => ({
            party: { kind: 'unit' as const, id: unitId },
            lines: [{ description: 'Maintenance', hsnSac: null, taxRateBp: 0n, amountMinor: 100n }],
            billTo: null,
          })),
        ),
      );
      const invoiceIds = (posted as unknown as { invoices?: { id: string }[] }).invoices?.map((i) => i.id) ?? [];
      const known = invoiceIds.length
        ? invoiceIds
        : (
            await db.superPool.query<{ id: string }>(
              `SELECT id::text FROM receivables.invoice WHERE tenant_id = $1 AND property_id = $2`,
              [w.tenant, property],
            )
          ).rows.map((r) => r.id);
      expect(known).toHaveLength(n);
      log.length = 0;
      const facts = await createNoticeDisplayQueries(w.deps.uow).invoices(w.tenant, property, [
        ...known,
        w.deps.ids.next(),
      ]);
      expect(facts.map((f) => f.id).sort()).toEqual([...known].sort());
      expect(facts.every((f) => f.unitId !== null && f.accountMemberId === null)).toBe(true);
      const reads = log.filter((q) => /FROM receivables\.invoice\b/.test(q));
      expect(reads.some((q) => /FOR UPDATE/.test(q))).toBe(false);
      counts.push(reads.length);
    }
    expect(counts).toEqual([1, 1, 1]);
  });

  it('R25 m1: receipts and payments are read in one unlocked statement each; unknown ids are absent', async () => {
    const w = recordingWorld();
    const property = w.property();
    value(await w.create(property));
    log.length = 0;
    const q = createNoticeDisplayQueries(w.deps.uow);
    expect(await q.receipts(w.tenant, property, [w.deps.ids.next(), w.deps.ids.next()])).toEqual([]);
    expect(await q.payments(w.tenant, property, [w.deps.ids.next(), w.deps.ids.next()])).toEqual([]);
    // The display read of each kind (other statements, such as a column subquery, name the table too).
    const receiptReads = log.filter((x) => /FROM receivables\.receipt r\s+WHERE r\.id = ANY/.test(x));
    const paymentReads = log.filter((x) => /FROM receivables\.payment p\s+WHERE p\.id = ANY/.test(x));
    expect([receiptReads.length, paymentReads.length]).toEqual([1, 1]);
    expect([...receiptReads, ...paymentReads].some((x) => /FOR UPDATE/.test(x))).toBe(false);
  });
});
