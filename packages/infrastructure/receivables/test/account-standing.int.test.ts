import { PaymentService, type InstrumentUploadSigner } from '@propsquare/application-receivables';
import { AccountStandingQuery } from '@propsquare/application-receivables/public';
import { UuidV7Generator } from '@propsquare/platform';
import { addDays, parseLocalDate, type LocalDate } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

describe('BR-BKG-06 / ADR-0011 ruling 2 the standing from is_overdue against real PostgreSQL', () => {
  it('BR-BIL-06: a posted invoice is not overdue on its due date and overdue by 1 day the day after (the property day)', async () => {
    const f = await fixture(['U-1']);
    const inv = await invoice(f, 'U-1');
    const due = parseLocalDate(inv.dueDate);
    const q = query(f);
    const on = await q.forAccounts({
      tenantId: f.w.tenant,
      propertyId: f.property,
      accountIds: [inv.accountId],
      today: due,
    });
    expect(on).toEqual([{ accountId: inv.accountId, oldestOverdueDueDate: null, daysOverdue: 0, overdueMinor: 0n }]);
    const after = await q.forAccounts({
      tenantId: f.w.tenant,
      propertyId: f.property,
      accountIds: [inv.accountId],
      today: addDays(due, 1),
    });
    expect(after).toEqual([
      { accountId: inv.accountId, oldestOverdueDueDate: inv.dueDate, daysOverdue: 1, overdueMinor: 118_000n },
    ]);
  });

  it('BR-BKG-06: a partially paid past-due invoice counts with its open amount; a paid and a cancelled one do not', async () => {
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
    const out = await query(f).forAccounts({
      tenantId: f.w.tenant,
      propertyId: f.property,
      accountIds: [partial.accountId, paid.accountId, cancelled.accountId],
      today,
    });
    expect(out).toEqual([
      { accountId: partial.accountId, oldestOverdueDueDate: partial.dueDate, daysOverdue: 61, overdueMinor: 68_000n },
      { accountId: paid.accountId, oldestOverdueDueDate: null, daysOverdue: 0, overdueMinor: 0n },
      { accountId: cancelled.accountId, oldestOverdueDueDate: null, daysOverdue: 0, overdueMinor: 0n },
    ]);
  });

  it('BR-BKG-06: the oldest overdue invoice decides the days and every overdue invoice adds its amount', async () => {
    const f = await fixture(['M-1']);
    const first = await invoice(f, 'M-1');
    f.w.setTime('2026-10-01T10:00:00');
    const second = await invoice(f, 'M-1');
    expect(second.accountId).toBe(first.accountId);
    const today = addDays(parseLocalDate(second.dueDate), 1);
    const [s] = await query(f).forAccounts({
      tenantId: f.w.tenant,
      propertyId: f.property,
      accountIds: [first.accountId],
      today,
    });
    expect(s).toEqual({
      accountId: first.accountId,
      oldestOverdueDueDate: first.dueDate,
      daysOverdue: 31,
      overdueMinor: 236_000n,
    });
  });

  it('OQ-20: by party: the unit names its account; a unit without an account owes nothing', async () => {
    const f = await fixture(['Q-1', 'Q-2']);
    const inv = await invoice(f, 'Q-1');
    const today = addDays(parseLocalDate(inv.dueDate), 10);
    const out = await query(f).forParties({
      tenantId: f.w.tenant,
      propertyId: f.property,
      parties: [
        { kind: 'unit', id: f.units['Q-2']! },
        { kind: 'unit', id: f.units['Q-1']! },
      ],
      today,
    });
    expect(out).toEqual([
      {
        party: { kind: 'unit', id: f.units['Q-2'] },
        accountId: null,
        oldestOverdueDueDate: null,
        daysOverdue: 0,
        overdueMinor: 0n,
      },
      {
        party: { kind: 'unit', id: f.units['Q-1'] },
        accountId: inv.accountId,
        oldestOverdueDueDate: inv.dueDate,
        daysOverdue: 10,
        overdueMinor: 118_000n,
      },
    ]);
  });
});

describe('NFR-08 @isolation the standing of another tenant or property is answered nothing', () => {
  it('NFR-08: another tenant, and another property of the same tenant, read no standing of these accounts', async () => {
    const f = await fixture(['I-1']);
    const inv = await invoice(f, 'I-1');
    const today: LocalDate = addDays(parseLocalDate(inv.dueDate), 90);
    const other = makeWorld(db, ISSUE_IST);
    const otherProperty = other.property();
    expect(
      await new AccountStandingQuery(other.deps).forAccounts({
        tenantId: other.tenant,
        propertyId: f.property,
        accountIds: [inv.accountId],
        today,
      }),
    ).toEqual([]);
    expect(
      await new AccountStandingQuery(other.deps).forParties({
        tenantId: other.tenant,
        propertyId: f.property,
        parties: [{ kind: 'unit', id: f.units['I-1']! }],
        today,
      }),
    ).toEqual([
      {
        party: { kind: 'unit', id: f.units['I-1'] },
        accountId: null,
        oldestOverdueDueDate: null,
        daysOverdue: 0,
        overdueMinor: 0n,
      },
    ]);
    const sibling = f.w.property();
    expect(
      await query(f).forAccounts({ tenantId: f.w.tenant, propertyId: sibling, accountIds: [inv.accountId], today }),
    ).toEqual([]);
    expect(otherProperty).not.toBe(f.property);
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

  it('0106: with sequential scans off the planner can answer the overdue read from the index', async () => {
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
      expect(rows.map((r) => r['QUERY PLAN']).join('\n')).toContain('invoice_open_by_account_due');
    } finally {
      client.release();
    }
  });
});
