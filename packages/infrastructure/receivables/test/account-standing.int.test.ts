import { PaymentService, type InstrumentUploadSigner } from '@propsquare/application-receivables';
import { AccountStandingQuery } from '@propsquare/application-receivables/public';
import { UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import { addDays, parseLocalDate, type LocalDate } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgAccountRepository } from '../src/invoice-repositories';
import { ReceiptTokenVault } from '../src/receipt-tokens';
import { startDb, type TestDb } from './support/db';
import { makeWorld, RECEIVABLES_KEY, value, type TestWorld } from './support/world';

/**
 * I6 slice 7 over PostgreSQL as ps_app with RLS (BR-BKG-06, AMN-05, OQ-20, OQ-219, ADR-0011 ruling 2, BR-BIL-06, NFR-08; migration
 * 0106). Receivables' published AccountStanding query reads the overdue invoices of the named accounts in one statement and decides
 * with `isOverdue` on the caller's property day: a posted invoice is overdue from the day after its due date (0 on the due date, 1
 * the day after), a partially paid one counts with its open amount, a paid and a cancelled one never count. Accounts are named by
 * id or by party (unit or member); another tenant's or property's ids are answered nothing. The partial index on open invoices by
 * account and due date (0106) exists with the predicate the read uses. Synthetic data only.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const ISSUE_IST = '2026-09-01T10:00:00';
const ISSUE_DAY = parseLocalDate('2026-09-01');
const LINE = { description: 'Maintenance charge', hsnSac: '998713', taxRateBp: 1800, amountMinor: 100_000 };
let keySeq = 0;
const idem = () => {
  const k = `stand-${ids.next()}-${++keySeq}`;
  return { key: k, requestHash: `h-${k}` };
};
const noFacts = { consumerFacts: async () => ({ memberId: null, activeUnitIds: new Set<string>() }) };
const uploads: InstrumentUploadSigner = {
  presignUpload: async (i) => ({ url: `https://uploads.invalid/${i.key}`, fields: { key: i.key }, expiresAt: 'x' }),
  inspectObject: async () => ({ contentType: 'image/jpeg', sizeBytes: 1_024 }),
};

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

interface Fixture {
  readonly w: TestWorld;
  readonly property: string;
  /** Unit code -> unit id. */
  readonly units: Record<string, string>;
  readonly payments: PaymentService;
}

async function fixture(codes: readonly string[]): Promise<Fixture> {
  const w = makeWorld(db, ISSUE_IST);
  const property = w.property();
  value(await w.create(property));
  const units: Record<string, string> = {};
  for (const code of codes) {
    const id = ids.next();
    units[code] = id;
    w.parties.unitRows.push({ tenantId: w.tenant, propertyId: property, id, status: 'vacant', code });
  }
  return {
    w,
    property,
    units,
    payments: new PaymentService(w.deps, new ReceiptTokenVault(RECEIVABLES_KEY), noFacts, uploads),
  };
}

async function invoice(f: Fixture, unit: string) {
  return value(
    await f.w.svc.invoices.create(
      f.w.admin,
      f.property,
      { target: { unitId: f.units[unit]! }, lines: [{ ...LINE }] },
      idem(),
      f.w.meta,
    ),
  ).body;
}

async function pay(f: Fixture, accountId: string, amountMinor: bigint) {
  return value(
    await f.payments.recordOffline(
      f.w.actor('ACCOUNTANT', f.property),
      f.property,
      { accountId, mode: 'cash', amountMinor, paymentDate: ISSUE_DAY, reference: null, bankName: null },
      idem(),
      f.w.meta,
    ),
  );
}

const status = async (invoiceId: string) =>
  (await db.superPool.query<{ status: string }>(`SELECT status FROM receivables.invoice WHERE id = $1`, [invoiceId]))
    .rows[0]!.status;

const query = (f: Fixture) => new AccountStandingQuery(f.w.deps);
/** Fix F9: the one published read, by party; fix F3: always bounded by a statement timeout. */
const unitParty = (f: Fixture, code: string) => ({ kind: 'unit' as const, id: f.units[code]! });
const standing = (
  f: Fixture,
  parties: { kind: 'unit' | 'member'; id: string }[],
  today: LocalDate,
  timeoutMs = 5_000,
) =>
  query(f).forParties({ tenantId: f.w.tenant, propertyId: f.property, parties, today, statementTimeoutMs: timeoutMs });

describe('BR-BKG-06 / ADR-0011 ruling 2 the standing from is_overdue against real PostgreSQL', () => {
  it('BR-BIL-06: a posted invoice is not overdue on its due date and overdue the day after (the property day)', async () => {
    const f = await fixture(['U-1']);
    const inv = await invoice(f, 'U-1');
    const due = parseLocalDate(inv.dueDate);
    const on = await standing(f, [unitParty(f, 'U-1')], due);
    expect(on).toEqual([{ party: unitParty(f, 'U-1'), accountId: inv.accountId, oldestOverdueDueDate: null }]);
    const after = await standing(f, [unitParty(f, 'U-1')], addDays(due, 1));
    expect(after).toEqual([
      { party: unitParty(f, 'U-1'), accountId: inv.accountId, oldestOverdueDueDate: inv.dueDate },
    ]);
  });

  it('BR-BKG-06: a partially paid past-due invoice counts; a paid and a cancelled one do not', async () => {
    const f = await fixture(['P-1', 'F-1', 'C-1']);
    const partial = await invoice(f, 'P-1');
    await pay(f, partial.accountId, 50_000n);
    expect(await status(partial.id)).toBe('partially_paid');
    const paid = await invoice(f, 'F-1');
    await pay(f, paid.accountId, 118_000n);
    expect(await status(paid.id)).toBe('paid');
    const cancelled = await invoice(f, 'C-1');
    value(
      await f.w.svc.invoices.cancel(
        f.w.admin,
        f.property,
        cancelled.id,
        {
          reason: 'Billed in error',
          version: (
            await db.superPool.query<{ version: number }>(`SELECT version FROM receivables.invoice WHERE id = $1`, [
              cancelled.id,
            ])
          ).rows[0]!.version,
        },
        idem(),
        f.w.meta,
      ),
    );
    expect(await status(cancelled.id)).toBe('cancelled');
    const today = addDays(parseLocalDate(partial.dueDate), 61);
    const out = await standing(f, [unitParty(f, 'P-1'), unitParty(f, 'F-1'), unitParty(f, 'C-1')], today);
    expect(out).toEqual([
      { party: unitParty(f, 'P-1'), accountId: partial.accountId, oldestOverdueDueDate: partial.dueDate },
      { party: unitParty(f, 'F-1'), accountId: paid.accountId, oldestOverdueDueDate: null },
      { party: unitParty(f, 'C-1'), accountId: cancelled.accountId, oldestOverdueDueDate: null },
    ]);
  });

  it('BR-BKG-06: the oldest overdue invoice decides', async () => {
    const f = await fixture(['M-1']);
    const first = await invoice(f, 'M-1');
    f.w.setTime('2026-10-01T10:00:00');
    const second = await invoice(f, 'M-1');
    expect(second.accountId).toBe(first.accountId);
    const today = addDays(parseLocalDate(second.dueDate), 1);
    const [s] = await standing(f, [unitParty(f, 'M-1')], today);
    expect(s).toEqual({ party: unitParty(f, 'M-1'), accountId: first.accountId, oldestOverdueDueDate: first.dueDate });
  });

  it('OQ-20: by party: the unit names its account; a unit without an account owes nothing', async () => {
    const f = await fixture(['Q-1', 'Q-2']);
    const inv = await invoice(f, 'Q-1');
    const today = addDays(parseLocalDate(inv.dueDate), 10);
    const out = await standing(f, [unitParty(f, 'Q-2'), unitParty(f, 'Q-1')], today);
    expect(out).toEqual([
      { party: unitParty(f, 'Q-2'), accountId: null, oldestOverdueDueDate: null },
      { party: unitParty(f, 'Q-1'), accountId: inv.accountId, oldestOverdueDueDate: inv.dueDate },
    ]);
  });

  it('F4 / OQ-20: by member: a member account with an overdue member-target invoice answers it; the unit read does not see it', async () => {
    const f = await fixture(['R-1']);
    const memberId = ids.next();
    f.w.parties.memberRows.push({
      tenantId: f.w.tenant,
      propertyId: f.property,
      id: memberId,
      name: 'Synthetic Member',
      status: 'active',
    });
    const inv = value(
      await f.w.svc.invoices.create(
        f.w.admin,
        f.property,
        { target: { memberId }, lines: [{ ...LINE }] },
        idem(),
        f.w.meta,
      ),
    ).body;
    const due = parseLocalDate(inv.dueDate);
    const member = { kind: 'member' as const, id: memberId };
    expect(await standing(f, [member], due)).toEqual([
      { party: member, accountId: inv.accountId, oldestOverdueDueDate: null },
    ]);
    expect(await standing(f, [member, unitParty(f, 'R-1')], addDays(due, 4))).toEqual([
      { party: member, accountId: inv.accountId, oldestOverdueDueDate: inv.dueDate },
      { party: unitParty(f, 'R-1'), accountId: null, oldestOverdueDueDate: null },
    ]);
  });

  it('BR-MNY-03: an invoice is never deleted (the 0031 column check refuses deleted_at even without triggers), so none is read as deleted', async () => {
    const f = await fixture(['X-1']);
    const inv = await invoice(f, 'X-1');
    const c = await db.superPool.connect();
    let code: string | null = null;
    try {
      await c.query(`SET session_replication_role = replica`);
      await c
        .query(`UPDATE receivables.invoice SET deleted_at = now() WHERE id = $1`, [inv.id])
        .catch((e: { code?: string }) => {
          code = e.code ?? 'unknown';
        });
    } finally {
      await c.query(`SET session_replication_role = origin`).catch(() => undefined);
      c.release();
    }
    expect(code).toBe('23514');
    const today = addDays(parseLocalDate(inv.dueDate), 30);
    expect(await standing(f, [unitParty(f, 'X-1')], today)).toEqual([
      { party: unitParty(f, 'X-1'), accountId: inv.accountId, oldestOverdueDueDate: inv.dueDate },
    ]);
  });
});

describe('F3 / OQ-219 the standing read is cancelled by the database after the caller statement timeout, read only', () => {
  it('F3: with the accounts locked the read gives up after the statement timeout with a TimeoutError, never waiting on', async () => {
    const f = await fixture(['T-1']);
    const inv = await invoice(f, 'T-1');
    const lock = await db.superPool.connect();
    try {
      await lock.query('BEGIN');
      await lock.query('LOCK TABLE receivables.billable_account IN ACCESS EXCLUSIVE MODE');
      const t0 = Date.now();
      const failed = await standing(f, [unitParty(f, 'T-1')], addDays(parseLocalDate(inv.dueDate), 3), 300).then(
        () => null,
        (e: unknown) => e as Error,
      );
      const ms = Date.now() - t0;
      expect(failed?.name).toBe('TimeoutError');
      expect(ms).toBeLessThan(1_500);
      // The message names no value read or written (CLAUDE.md section 10).
      expect(failed?.message).not.toContain(f.units['T-1']!);
    } finally {
      await lock.query('ROLLBACK').catch(() => undefined);
      lock.release();
    }
    // Once the lock is gone the same read answers.
    expect(
      (await standing(f, [unitParty(f, 'T-1')], addDays(parseLocalDate(inv.dueDate), 3)))[0]!.oldestOverdueDueDate,
    ).toBe(inv.dueDate);
  });

  it('F3: the repository read leaves its transaction read only and its timeouts set locally', async () => {
    const f = await fixture(['T-2']);
    await invoice(f, 'T-2');
    const settings = await withTenantTransaction(
      db.appPool,
      { tenantId: f.w.tenant, propertyId: f.property },
      async (tx) => {
        const repo = new PgAccountRepository(tx.client, ids, f.w.tenant, f.property, null);
        await repo.standingOf([unitParty(f, 'T-2')], parseLocalDate('2026-12-01'), { timeoutMs: 1_234 });
        const { rows } = await tx.client.query<{ ro: string; st: string; lt: string }>(
          `SELECT current_setting('transaction_read_only') AS ro, current_setting('statement_timeout') AS st,
                current_setting('lock_timeout') AS lt`,
        );
        const write = await tx.client
          .query(`UPDATE receivables.billable_account SET updated_at = updated_at WHERE false`)
          .then(
            () => null,
            (e: { code?: string }) => e.code ?? 'unknown',
          );
        return { ...rows[0]!, write };
      },
    );
    expect(settings).toEqual({ ro: 'on', st: '1234ms', lt: '1234ms', write: '25006' });
  });
});

describe('NFR-08 @isolation the standing of another tenant or property is answered nothing', () => {
  it('NFR-08: another tenant, and another property of the same tenant, read no standing of these accounts', async () => {
    const f = await fixture(['I-1']);
    const inv = await invoice(f, 'I-1');
    const today: LocalDate = addDays(parseLocalDate(inv.dueDate), 90);
    const other = makeWorld(db, ISSUE_IST);
    expect(
      await new AccountStandingQuery(other.deps).forParties({
        tenantId: other.tenant,
        propertyId: f.property,
        parties: [unitParty(f, 'I-1')],
        today,
        statementTimeoutMs: 5_000,
      }),
    ).toEqual([{ party: unitParty(f, 'I-1'), accountId: null, oldestOverdueDueDate: null }]);
    const sibling = f.w.property();
    expect(
      await query(f).forParties({
        tenantId: f.w.tenant,
        propertyId: sibling,
        parties: [unitParty(f, 'I-1')],
        today,
        statementTimeoutMs: 5_000,
      }),
    ).toEqual([{ party: unitParty(f, 'I-1'), accountId: null, oldestOverdueDueDate: null }]);
  });

  it('NFR-08 (defence in depth): without RLS (a superuser connection) the explicit tenant and property predicates still answer nothing', async () => {
    const f = await fixture(['I-2']);
    const inv = await invoice(f, 'I-2');
    const today = addDays(parseLocalDate(inv.dueDate), 30);
    const c = await db.superPool.connect();
    try {
      await c.query('BEGIN');
      const read = (tenantId: string, propertyId: string) =>
        new PgAccountRepository(c, ids, tenantId, propertyId, null).standingOf([unitParty(f, 'I-2')], today, {
          timeoutMs: 5_000,
        });
      expect((await read(f.w.tenant, f.property)).map((r) => r.accountId)).toEqual([inv.accountId]);
      expect(await read(ids.next(), f.property)).toEqual([]);
      expect(await read(f.w.tenant, ids.next())).toEqual([]);
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      c.release();
    }
  });
});

describe('BR-BKG-06 / migration 0106 the partial index on open invoices by account and due date', () => {
  it('0106: the index exists on receivables.invoice over (tenant, property, account, due date) for posted and partially paid rows', async () => {
    const { rows } = await db.superPool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = 'receivables' AND indexname = 'invoice_open_by_account_due'`,
    );
    expect(rows.length).toBe(1);
    const def = rows[0]!.indexdef;
    expect(def).toContain('ON receivables.invoice');
    expect(def).toMatch(/\(tenant_id, property_id, account_id, due_date\)/);
    expect(def).toMatch(/WHERE .*status.*'posted'.*'partially_paid'/);
    expect(def).toMatch(/deleted_at IS NULL/);
  });

  it('0106 / OQ-404 (R44): after ANALYZE, with sequential scans off, the overdue read is answered by an index (no Seq Scan), whichever partial index the planner picks', async () => {
    await db.superPool.query('ANALYZE receivables.invoice');
    const client = await db.superPool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL enable_seqscan = off');
      const { rows } = await client.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN SELECT account_id, due_date FROM receivables.invoice
          WHERE tenant_id = $1 AND property_id = $2 AND account_id = ANY($3::uuid[])
            AND status IN ('posted', 'partially_paid') AND deleted_at IS NULL AND due_date < $4::date`,
        [ids.next(), ids.next(), [ids.next()], '2026-12-03'],
      );
      await client.query('ROLLBACK');
      const plan = rows.map((r) => r['QUERY PLAN']).join('\n');
      expect(plan).toMatch(/Index (Only )?Scan|Bitmap Index Scan/);
      expect(plan).not.toMatch(/Seq Scan/);
    } finally {
      client.release();
    }
  });
});
