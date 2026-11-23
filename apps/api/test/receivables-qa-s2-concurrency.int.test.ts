import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import {
  cancelInvoice,
  deadlocks,
  expectLedgerAndNumbering,
  LINE,
  makeProperty,
  newGstin,
  newKey,
  postInvoice,
  sql,
  unitBody,
  type PropertyFixture,
} from './support/receivables-s2';
import { buildWorld, freshToken, type TenantWorld } from './support/world';

/**
 * Independent contract-tester suite, I4 slice 2 concurrency and time (BR-MNY-04, BR-MNY-05, BR-MNY-06, BR-BIL-06,
 * BIL-10, ADR-0007, ADR-0015 addendum B, OQ-67). Parallel requests go through the production HTTP pipeline into one real
 * PostgreSQL (pool of 10). Assertions are on database truth, on the absence of 5xx and on pg_stat_database deadlocks.
 * The clock only moves forward: concurrency first (2026-11-23 10:00 IST), then the time-dependent blocks.
 */
let h: Harness;
let a: TenantWorld;
let token: string;

const IST_BASE = '2026-11-23T10:00:00+05:30';
async function at(iso: string): Promise<void> {
  h.clock.advanceMs(Date.parse(iso) - h.clock.now().getTime());
  token = await freshToken(h, a.admin);
}

const codes = (prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => `${prefix}-${String(i + 1).padStart(3, '0')}`);
const rows = <T extends Record<string, unknown>>(text: string, params: unknown[] = []) => sql<T>(h, text, params);

interface Res {
  status: number;
  body: { error?: { code?: string }; id?: string; number?: string; status?: string; version?: number };
}
const tally = (rs: Res[]) => {
  const t: Record<string, number> = {};
  for (const r of rs) {
    const k = `${r.status}${r.body?.error?.code ? ` ${r.body.error.code}` : ''}`;
    t[k] = (t[k] ?? 0) + 1;
  }
  return JSON.stringify(t);
};
const no5xx = (rs: Res[]) => expect(rs.filter((r) => r.status >= 500).length, tally(rs)).toBe(0);

/** previous_balance on each invoice equals the account balance the ledger held just before its own entry (BR-MNY-04). */
async function expectPreviousBalances(props: string[], label: string) {
  const bad = await rows(
    `SELECT i.id FROM receivables.invoice i
       JOIN receivables.ledger_entry l ON l.ref_id = i.id AND l.entry_type = 'invoice_posted'
      WHERE i.property_id = ANY($1::uuid[]) AND i.previous_balance_minor <> l.balance_after - l.balance_delta`,
    [props],
  );
  expect(bad, `${label}: previous balance equals the ledger balance before the invoice`).toEqual([]);
}

let C1: PropertyFixture;
let C2: PropertyFixture;
let C3: PropertyFixture;
let C5: PropertyFixture;
let C9: PropertyFixture;
let K: PropertyFixture;
let N: PropertyFixture;
let L: PropertyFixture;
const REG = newGstin();

beforeAll(async () => {
  h = await startHarness();
  a = (await buildWorld(h)).alpha;
  await at(IST_BASE);
  C1 = await makeProperty(h, token, 'Conc One', { unitCodes: codes('A', 40) });
  C2 = await makeProperty(h, token, 'Conc Two', {
    unitCodes: codes('B', 20),
    taxRegistration: REG,
    invoicePrefix: 'CA',
  });
  C3 = await makeProperty(h, token, 'Conc Three', {
    unitCodes: codes('C', 20),
    taxRegistration: REG,
    invoicePrefix: 'CB',
  });
  C5 = await makeProperty(h, token, 'Conc Five', { unitCodes: codes('E', 25) });
  C9 = await makeProperty(h, token, 'Conc Nine', { unitCodes: codes('P', 100) });
}, 600_000);
afterAll(async () => {
  await sql(h, `DROP TRIGGER IF EXISTS qa_fault ON receivables.ledger_entry`).catch(() => undefined);
  h?.clock.reset();
  await h?.close();
});

describe('BR-MNY-05 / ADR-0015 @concurrency parallel postings', () => {
  it('BR-MNY-05 @concurrency: 40 parallel postings on one property and one series number exactly 1..40, no deadlock, no 5xx', async () => {
    const d0 = await deadlocks(h);
    const rs = (await Promise.all(
      codes('A', 40).map((c) => postInvoice(h, token, C1.id, unitBody(C1.units[c]!))),
    )) as Res[];
    no5xx(rs);
    expect(tally(rs)).toBe('{"201":40}');
    const seqs = await rows<{ s: number }>(
      `SELECT sequence_no AS s FROM receivables.invoice WHERE property_id = $1 ORDER BY sequence_no`,
      [C1.id],
    );
    expect(seqs.map((x) => x.s)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
    expect(new Set(rs.map((r) => r.body.number)).size).toBe(40);
    expect(await deadlocks(h)).toBe(d0);
    await expectLedgerAndNumbering(h, [C1.id], 'C1');
    await expectPreviousBalances([C1.id], 'C1');
  });

  it('BR-MNY-04 @concurrency: 30 parallel postings on ONE account keep a contiguous ledger, exact balance and previous balances', async () => {
    const d0 = await deadlocks(h);
    const unit = C1.units['A-001']!;
    const rs = (await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        postInvoice(h, token, C1.id, unitBody(unit, [{ ...LINE, amountMinor: 1000 + i, taxRateBp: 0 }])),
      ),
    )) as Res[];
    no5xx(rs);
    expect(tally(rs)).toBe('{"201":30}');
    await expectLedgerAndNumbering(h, [C1.id], 'one account');
    await expectPreviousBalances([C1.id], 'one account');
    const acct = (
      await rows<{ b: string; n: string }>(
        `SELECT balance_minor::text AS b, ledger_seq::text AS n FROM receivables.billable_account WHERE unit_id = $1`,
        [unit],
      )
    )[0]!;
    expect(acct.n).toBe('31'); // 1 earlier posting + 30
    expect(await deadlocks(h)).toBe(d0);
  });

  it('BR-MNY-05 @concurrency: 20 + 20 parallel postings on two properties of ONE registration (separate prefixes) are gapless on each', async () => {
    const d0 = await deadlocks(h);
    const rs = (await Promise.all([
      ...codes('B', 20).map((c) => postInvoice(h, token, C2.id, unitBody(C2.units[c]!))),
      ...codes('C', 20).map((c) => postInvoice(h, token, C3.id, unitBody(C3.units[c]!))),
    ])) as Res[];
    no5xx(rs);
    expect(tally(rs)).toBe('{"201":40}');
    await expectLedgerAndNumbering(h, [C2.id, C3.id], 'one registration');
    expect(rs.filter((r) => r.body.number?.startsWith('CA/')).length).toBe(20);
    expect(rs.filter((r) => r.body.number?.startsWith('CB/')).length).toBe(20);
    expect(await deadlocks(h)).toBe(d0);
  });

  it('BR-MNY-05 @concurrency: a mixed storm of postings across accounts and cancels keeps every invariant', async () => {
    const d0 = await deadlocks(h);
    const P = await makeProperty(h, token, 'Conc Mix', { unitCodes: codes('M', 10) });
    const first = (await Promise.all(
      codes('M', 10).map((c) => postInvoice(h, token, P.id, unitBody(P.units[c]!))),
    )) as Res[];
    expect(tally(first)).toBe('{"201":10}');
    const cancels = first
      .slice(0, 5)
      .map((r) => cancelInvoice(h, token, P.id, r.body.id!, { reason: 'Mix', version: 1 }));
    const more = codes('M', 10).flatMap((c) => [0, 1].map(() => postInvoice(h, token, P.id, unitBody(P.units[c]!))));
    const rs = (await Promise.all([...cancels, ...more])) as Res[];
    no5xx(rs);
    expect(rs.filter((r) => r.status !== 200 && r.status !== 201).length, tally(rs)).toBe(0);
    await expectLedgerAndNumbering(h, [P.id], 'mix');
    await expectPreviousBalances([P.id], 'mix');
    expect(await deadlocks(h)).toBe(d0);
  });
});

describe('BR-MNY-05 / BR-MNY-03 @concurrency forced rollbacks leave no gap, no ledger row and no stored key', () => {
  it('BR-MNY-05 @concurrency: 10 of 30 parallel postings fail after the number is taken; committed numbers are 1..20 and the keys are free', async () => {
    const P = await makeProperty(h, token, 'Conc Fault', { unitCodes: codes('F', 30) });
    await sql(
      h,
      `CREATE OR REPLACE FUNCTION public.qa_fault() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN IF NEW.balance_delta IN (777700, -888800) THEN RAISE EXCEPTION 'qa injected fault 777700'; END IF; RETURN NEW; END $$`,
    );
    await sql(
      h,
      `CREATE TRIGGER qa_fault BEFORE INSERT ON receivables.ledger_entry FOR EACH ROW EXECUTE FUNCTION public.qa_fault()`,
    );
    try {
      const d0 = await deadlocks(h);
      const keys = codes('F', 30).map(() => newKey(h));
      const calls = codes('F', 30).map((c, i) =>
        postInvoice(
          h,
          token,
          P.id,
          unitBody(P.units[c]!, [
            { ...LINE, taxRateBp: 0, amountMinor: i % 3 === 0 && i < 30 && i / 3 < 10 ? 777_700 : 1000 + i },
          ]),
          keys[i],
        ),
      );
      const rs = (await Promise.all(calls)) as Res[];
      const faulty = rs.filter((_, i) => i % 3 === 0 && i / 3 < 10);
      const healthy = rs.filter((_, i) => !(i % 3 === 0 && i / 3 < 10));
      expect(
        faulty.every((r) => r.status >= 400),
        tally(rs),
      ).toBe(true);
      expect(
        healthy.every((r) => r.status === 201),
        tally(rs),
      ).toBe(true);
      for (const r of faulty) expect(JSON.stringify(r.body)).not.toMatch(/injected|qa_fault|ledger_entry/);
      const seqs = await rows<{ s: number }>(
        `SELECT sequence_no AS s FROM receivables.invoice WHERE property_id = $1 ORDER BY 1`,
        [P.id],
      );
      expect(seqs.map((x) => x.s)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
      expect(
        (await rows(`SELECT 1 FROM receivables.number_series WHERE property_id = $1 AND next_number = 21`, [P.id]))
          .length,
      ).toBe(1);
      expect(
        (
          await rows(
            `SELECT 1 FROM receivables.outbox_event WHERE property_id = $1 AND type LIKE 'receivables.invoice.%'`,
            [P.id],
          )
        ).length,
      ).toBe(20);
      // A failed posting leaves no stored key: exactly the 20 committed ones are stored.
      const stored = await rows(
        `SELECT 1 FROM receivables.idempotency_key WHERE split_part(key, ':', 2) = ANY($1::text[])`,
        [keys],
      );
      expect(stored.length).toBe(20);
      expect(await deadlocks(h)).toBe(d0);
      await expectLedgerAndNumbering(h, [P.id], 'after rollbacks');
      // With the fault removed the same keys and bodies succeed and continue the numbering at 21.
      await sql(h, `DROP TRIGGER qa_fault ON receivables.ledger_entry`);
      const retry = (await Promise.all(
        codes('F', 30).flatMap((c, i) =>
          i % 3 === 0 && i / 3 < 10
            ? [
                postInvoice(
                  h,
                  token,
                  P.id,
                  unitBody(P.units[c]!, [{ ...LINE, taxRateBp: 0, amountMinor: 777_700 }]),
                  keys[i],
                ),
              ]
            : [],
        ),
      )) as Res[];
      expect(tally(retry)).toBe('{"201":10}');
      await expectLedgerAndNumbering(h, [P.id], 'after retry');
    } finally {
      await sql(h, `DROP TRIGGER IF EXISTS qa_fault ON receivables.ledger_entry`);
    }
  });

  it('BIL-10 @concurrency: a cancel that fails after its ledger row leaves the invoice posted, the balance and ledger unchanged', async () => {
    const P = await makeProperty(h, token, 'Conc CancelFault', { unitCodes: codes('G', 2) });
    const inv = (await postInvoice(
      h,
      token,
      P.id,
      unitBody(P.units['G-001']!, [{ ...LINE, taxRateBp: 0, amountMinor: 888_800 }]),
    )) as Res;
    expect(inv.status).toBe(201);
    await sql(
      h,
      `CREATE TRIGGER qa_fault BEFORE INSERT ON receivables.ledger_entry FOR EACH ROW EXECUTE FUNCTION public.qa_fault()`,
    );
    try {
      const k = newKey(h);
      const bad = (await cancelInvoice(h, token, P.id, inv.body.id!, { reason: 'Faulty', version: 1 }, k)) as Res;
      expect(bad.status).toBeGreaterThanOrEqual(400);
      const row = (
        await rows<{ status: string; version: number; cancelled_at: string | null }>(
          `SELECT status, version, cancelled_at::text FROM receivables.invoice WHERE id = $1`,
          [inv.body.id],
        )
      )[0]!;
      expect(row).toEqual({ status: 'posted', version: 1, cancelled_at: null });
      expect((await rows(`SELECT 1 FROM receivables.ledger_entry WHERE ref_id = $1`, [inv.body.id])).length).toBe(1);
      await sql(h, `DROP TRIGGER qa_fault ON receivables.ledger_entry`);
      const good = (await cancelInvoice(h, token, P.id, inv.body.id!, { reason: 'Faulty', version: 1 }, k)) as Res;
      expect(good.status, JSON.stringify(good.body)).toBe(200);
      await expectLedgerAndNumbering(h, [P.id], 'cancel rollback');
    } finally {
      await sql(h, `DROP TRIGGER IF EXISTS qa_fault ON receivables.ledger_entry`);
    }
  });
});

describe('BIL-10 / ADR-0007 @concurrency cancellations', () => {
  it('BIL-10 @concurrency: 8 cancels of one invoice with different keys: exactly one 200, the rest 409, one ledger row', async () => {
    const d0 = await deadlocks(h);
    const unit = C5.units['E-001']!;
    const inv = (await postInvoice(h, token, C5.id, unitBody(unit))) as Res;
    const rs = (await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        cancelInvoice(h, token, C5.id, inv.body.id!, { reason: `Race ${i}`, version: 1 }),
      ),
    )) as Res[];
    no5xx(rs);
    expect(rs.filter((r) => r.status === 200).length, tally(rs)).toBe(1);
    expect(rs.filter((r) => r.status === 409).length, tally(rs)).toBe(7);
    expect(
      (
        await rows(`SELECT 1 FROM receivables.ledger_entry WHERE ref_id = $1 AND entry_type = 'invoice_cancelled'`, [
          inv.body.id,
        ])
      ).length,
    ).toBe(1);
    expect(
      (await rows<{ version: number }>(`SELECT version FROM receivables.invoice WHERE id = $1`, [inv.body.id]))[0]!
        .version,
    ).toBe(2);
    expect(await deadlocks(h)).toBe(d0);
  });

  it('ADR-0007 @concurrency: 8 cancels with ONE key and one body cancel once; every answer is 200 or a retryable 409; the replay is the first answer', async () => {
    const inv = (await postInvoice(h, token, C5.id, unitBody(C5.units['E-002']!))) as Res;
    const k = newKey(h);
    const body = { reason: 'Same key', version: 1 };
    const rs = (await Promise.all(
      Array.from({ length: 8 }, () => cancelInvoice(h, token, C5.id, inv.body.id!, body, k)),
    )) as Res[];
    no5xx(rs);
    expect(
      rs.every((r) => r.status === 200 || r.status === 409),
      tally(rs),
    ).toBe(true);
    expect(rs.some((r) => r.status === 200)).toBe(true);
    expect(
      (
        await rows(`SELECT 1 FROM receivables.ledger_entry WHERE ref_id = $1 AND entry_type = 'invoice_cancelled'`, [
          inv.body.id,
        ])
      ).length,
    ).toBe(1);
    const later = (await cancelInvoice(h, token, C5.id, inv.body.id!, body, k)) as Res;
    expect(later.status).toBe(200);
    expect(later.body.status).toBe('cancelled');
  });

  it('ADR-0007 @concurrency: 10 parallel creates with one key and one body create exactly one invoice and one number', async () => {
    const k = newKey(h);
    const body = unitBody(C5.units['E-003']!);
    const rs = (await Promise.all(Array.from({ length: 10 }, () => postInvoice(h, token, C5.id, body, k)))) as Res[];
    no5xx(rs);
    const ok = rs.filter((r) => r.status === 201);
    expect(ok.length, tally(rs)).toBeGreaterThanOrEqual(1);
    expect(
      rs.every((r) => r.status === 201 || r.status === 409),
      tally(rs),
    ).toBe(true);
    expect(new Set(ok.map((r) => r.body.id)).size).toBe(1);
    expect(
      (
        await rows(
          `SELECT 1 FROM receivables.invoice WHERE account_id = (SELECT id FROM receivables.billable_account WHERE unit_id = $1)`,
          [C5.units['E-003']],
        )
      ).length,
    ).toBe(1);
  });

  it('BIL-10 / ADR-0015 @concurrency: a cancel racing 8 postings on the same account, repeated 5 times, keeps ledger, balance and previous balances exact', async () => {
    const P = await makeProperty(h, token, 'Conc CancelRace', { unitCodes: codes('R', 5) });
    const d0 = await deadlocks(h);
    for (let round = 0; round < 5; round++) {
      const unit = P.units[`R-00${round + 1}`]!;
      const inv = (await postInvoice(h, token, P.id, unitBody(unit))) as Res;
      const rs = (await Promise.all([
        cancelInvoice(h, token, P.id, inv.body.id!, { reason: 'Race', version: 1 }),
        ...Array.from({ length: 8 }, (_, i) =>
          postInvoice(h, token, P.id, unitBody(unit, [{ ...LINE, amountMinor: 500 + i }])),
        ),
      ])) as Res[];
      no5xx(rs);
      expect(rs.filter((r) => r.status !== 200 && r.status !== 201).length, tally(rs)).toBe(0);
    }
    await expectLedgerAndNumbering(h, [P.id], 'cancel race');
    await expectPreviousBalances([P.id], 'cancel race');
    expect(await deadlocks(h)).toBe(d0);
  });
});

describe('OQ-67 / ADR-0015 @concurrency an entity change racing postings', () => {
  it('OQ-67 @concurrency: a change racing 8 postings: if the change took effect no posting succeeded; if a posting succeeded the change was refused', async () => {
    const d0 = await deadlocks(h);
    const outcomes: string[] = [];
    for (let round = 0; round < 6; round++) {
      const P = await makeProperty(h, token, `Conc Entity ${round}`, { unitCodes: codes('N', 8) });
      const entity = (
        await rows<{ id: string; version: number }>(
          `SELECT id, version FROM receivables.collecting_entity WHERE property_id = $1`,
          [P.id],
        )
      )[0]!;
      const change = h.req('post', `/properties/${P.id}/collecting-entities`, {
        token,
        body: {
          legalName: 'Replacement Trust',
          taxRegistration: null,
          bank: {
            accountHolderName: 'Replacement Trust',
            accountNumber: '610020030040',
            ifsc: 'TEST0QASL03',
            bankName: 'Synthetic Test Bank',
          },
          replacesEntityId: entity.id,
          replacesVersion: entity.version,
        },
        headers: { 'Idempotency-Key': newKey(h) },
      });
      const posts = codes('N', 8).map((c) => postInvoice(h, token, P.id, unitBody(P.units[c]!)));
      const all = (await Promise.all(round % 2 === 0 ? [change, ...posts] : [...posts, change])) as Res[];
      const changeRes = round % 2 === 0 ? all[0]! : all[all.length - 1]!;
      const postRes = round % 2 === 0 ? all.slice(1) : all.slice(0, -1);
      no5xx(all);
      const created = postRes.filter((r) => r.status === 201).length;
      outcomes.push(`${changeRes.status}/${created}`);
      if (changeRes.status === 201) {
        expect(created, `round ${round}: a change took effect yet a posting succeeded (${tally(all)})`).toBe(0);
        expect(
          postRes.every((r) => r.status === 409 && r.body.error?.code === 'ENTITY_CHANGE_PENDING'),
          tally(all),
        ).toBe(true);
      } else {
        expect(created, `round ${round}: neither the change nor a posting succeeded (${tally(all)})`).toBeGreaterThan(
          0,
        );
        expect(['ENTITY_CHANGE_BLOCKED', 'CONFLICT']).toContain(changeRes.body.error?.code);
      }
      const used = await rows<{ collecting_entity_id: string }>(
        `SELECT DISTINCT collecting_entity_id FROM receivables.invoice WHERE property_id = $1`,
        [P.id],
      );
      for (const u of used) expect(u.collecting_entity_id).toBe(entity.id);
      await expectLedgerAndNumbering(h, [P.id], `entity race ${round}`);
    }
    expect(await deadlocks(h)).toBe(d0);
    expect(outcomes.length).toBe(6);
  });
});

describe('BR-MNY-05 @concurrency more requests than pool connections', () => {
  it('BR-MNY-05 @concurrency: 100 simultaneous postings over a pool of 10 all finish; successes are gapless; no leaked transaction', async () => {
    const d0 = await deadlocks(h);
    const started = Date.now();
    const rs = (await Promise.all(
      codes('P', 100).map((c) => postInvoice(h, token, C9.id, unitBody(C9.units[c]!))),
    )) as Res[];
    const took = Date.now() - started;
    no5xx(rs);
    const t = tally(rs);
    expect(
      rs.every((r) => r.status === 201 || (r.status === 409 && r.body.error?.code === 'CONFLICT')),
      t,
    ).toBe(true);
    expect(rs.filter((r) => r.status === 201).length, `${t} in ${took} ms`).toBeGreaterThan(0);
    expect(await deadlocks(h)).toBe(d0);
    await expectLedgerAndNumbering(h, [C9.id], 'pool storm');
    const idle = await rows(
      `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'`,
    );
    expect(idle).toEqual([]);
    // Nothing is wedged: the next posting works and takes the next number.
    const after = (await postInvoice(h, token, C9.id, unitBody(C9.units['P-001']!))) as Res;
    expect(after.status).toBe(201);
    // 409 CONFLICT is a documented, retryable answer; the retried postings must then succeed.
    const failed = codes('P', 100).filter((_, i) => rs[i]!.status !== 201);
    const retried = (await Promise.all(
      failed.map((c) => postInvoice(h, token, C9.id, unitBody(C9.units[c]!))),
    )) as Res[];
    expect(
      retried.every((r) => r.status === 201),
      tally(retried),
    ).toBe(true);
    await expectLedgerAndNumbering(h, [C9.id], 'pool storm retried');
    console.log(`pool storm: ${t} in ${took} ms`);
  }, 300_000);
});

describe('BR-MNY-06 property-local document dates, per property timezone @concurrency', () => {
  const TZ = { kolkata: 'Asia/Kolkata', auckland: 'Pacific/Auckland', la: 'America/Los_Angeles' } as const;

  it('BR-MNY-06: at 2026-11-23T20:00Z the issue date, due date and ledger date are the day of each property, not the UTC day', async () => {
    await at('2026-11-23T20:00:00Z');
    K = await makeProperty(h, token, 'Tz Kolkata', { timezone: TZ.kolkata, unitCodes: ['K-001', 'K-002'] });
    N = await makeProperty(h, token, 'Tz Auckland', { timezone: TZ.auckland, unitCodes: ['N-001', 'N-002'] });
    L = await makeProperty(h, token, 'Tz LosAngeles', { timezone: TZ.la, unitCodes: ['L-001', 'L-002'] });
    const k = (await postInvoice(h, token, K.id, unitBody(K.units['K-001']!))) as Res & {
      body: { issueDate: string; dueDate: string };
    };
    const n = (await postInvoice(h, token, N.id, unitBody(N.units['N-001']!))) as Res & {
      body: { issueDate: string; dueDate: string };
    };
    const l = (await postInvoice(h, token, L.id, unitBody(L.units['L-001']!))) as Res & {
      body: { issueDate: string; dueDate: string };
    };
    expect(k.status, JSON.stringify(k.body)).toBe(201);
    expect([k.body.issueDate, k.body.dueDate]).toEqual(['2026-11-24', '2026-12-09']); // 01:30 IST on the 24th
    expect([n.body.issueDate, n.body.dueDate]).toEqual(['2026-11-24', '2026-12-09']); // 09:00 NZDT on the 24th
    expect([l.body.issueDate, l.body.dueDate]).toEqual(['2026-11-23', '2026-12-08']); // 12:00 PST on the 23rd
    const led = await rows<{ property_id: string; d: string }>(
      `SELECT property_id, business_date::text AS d FROM receivables.ledger_entry WHERE property_id = ANY($1::uuid[])`,
      [[K.id, N.id, L.id]],
    );
    expect(led.find((x) => x.property_id === L.id)!.d).toBe('2026-11-23');
    expect(led.find((x) => x.property_id === K.id)!.d).toBe('2026-11-24');
  });

  it('BR-BIL-06: isOverdue flips at the first instant of the day after the due date in each property timezone, never earlier', async () => {
    const read = async (p: PropertyFixture, inv: string) =>
      (await h.get(`/properties/${p.id}/invoices/${inv}`, token)).body as { isOverdue: boolean; status: string };
    const lInv = (await rows<{ id: string }>(`SELECT id FROM receivables.invoice WHERE property_id = $1`, [L.id]))[0]!
      .id;
    const kInv = (await rows<{ id: string }>(`SELECT id FROM receivables.invoice WHERE property_id = $1`, [K.id]))[0]!
      .id;
    // Los Angeles: due 2026-12-08, so overdue from 2026-12-09 00:00 PST = 08:00Z.
    await at('2026-12-08T07:59:59Z');
    expect((await read(L, lInv)).isOverdue).toBe(false);
    await at('2026-12-09T07:59:59Z');
    expect((await read(L, lInv)).isOverdue).toBe(false); // 2026-12-08 23:59:59 PST
    await at('2026-12-09T08:00:00Z');
    expect((await read(L, lInv)).isOverdue).toBe(true);
    // Kolkata: due 2026-12-09, overdue from 2026-12-10 00:00 IST = 2026-12-09T18:30Z.
    await at('2026-12-09T18:29:59Z');
    expect((await read(K, kInv)).isOverdue).toBe(false);
    const list0 = (await h.get(`/properties/${K.id}/invoices`, token)).body.items[0] as { isOverdue: boolean };
    expect(list0.isOverdue).toBe(false);
    await at('2026-12-09T18:30:00Z');
    expect((await read(K, kInv)).isOverdue).toBe(true);
    const list1 = (await h.get(`/properties/${K.id}/invoices`, token)).body.items[0] as { isOverdue: boolean };
    expect(list1.isOverdue).toBe(true);
    // The state is never flipped by time.
    expect((await read(K, kInv)).status).toBe('posted');
    expect(
      (await rows<{ status: string }>(`SELECT status FROM receivables.invoice WHERE id = $1`, [kInv]))[0]!.status,
    ).toBe('posted');
  });

  it('BR-BIL-06: partially paid past due is overdue; paid, cancelled and a due date today are not', async () => {
    const inv = async (unit: string) =>
      (await postInvoice(h, token, K.id, unitBody(K.units[unit]!))) as Res & { body: { id: string } };
    // Posted now (2026-12-10 IST day 1): due 2026-12-25.
    const part = await inv('K-001');
    const paid = await inv('K-001');
    const cancelled = await inv('K-002');
    const unpaid = await inv('K-002');
    // A due date cannot be moved (immutable): move the clock beyond every due date instead.
    await at('2027-01-05T10:00:00Z');
    const pOpen = await rows<{ id: string }>(`SELECT id FROM receivables.invoice WHERE id IN ($1, $2)`, [
      part.body.id,
      paid.body.id,
    ]);
    expect(pOpen.length).toBe(2);
    await sql(
      h,
      `UPDATE receivables.invoice SET amount_paid_minor = 1000, status = 'partially_paid', version = version + 1 WHERE id = $1`,
      [part.body.id],
    );
    await sql(
      h,
      `UPDATE receivables.invoice SET amount_paid_minor = total_minor, status = 'paid', version = version + 1 WHERE id = $1`,
      [paid.body.id],
    );
    const get = async (id: string) =>
      (await h.get(`/properties/${K.id}/invoices/${id}`, token)).body as { isOverdue: boolean; status: string };
    expect((await get(part.body.id)).isOverdue).toBe(true);
    expect((await get(paid.body.id)).isOverdue).toBe(false);
    expect((await get(unpaid.body.id)).isOverdue).toBe(true); // control: an unpaid posted invoice well past due
    const c = (await cancelInvoice(h, token, K.id, cancelled.body.id, { reason: 'x', version: 1 })) as Res;
    expect(c.status).toBe(200);
    // BR-MNY-06: the cancellation row of the ledger carries the property-local day of the cancel.
    const cancelRow = await rows<{ d: string }>(
      `SELECT business_date::text AS d FROM receivables.ledger_entry WHERE ref_id = $1 AND entry_type = 'invoice_cancelled'`,
      [cancelled.body.id],
    );
    expect(cancelRow.map((r) => r.d)).toEqual(['2027-01-05']);
    expect((await get(cancelled.body.id)).isOverdue).toBe(false);
    const filtered = (await h.get(`/properties/${K.id}/invoices`, token, { status: 'partially_paid' })).body.items as {
      id: string;
      isOverdue: boolean;
    }[];
    expect(filtered.map((x) => x.id)).toContain(part.body.id);
    expect(filtered.every((x) => x.isOverdue)).toBe(true);
    // Park the settled invoices so the reconciliation below stays about postings.
    await sql(h, `UPDATE receivables.invoice SET amount_paid_minor = 0, status = 'posted' WHERE id = ANY($1::uuid[])`, [
      [part.body.id, paid.body.id],
    ]);
  });

  it('BR-BIL-06: an invoice is not overdue on its due date itself', async () => {
    await at('2027-01-10T10:00:00Z');
    const fresh = (await postInvoice(h, token, K.id, unitBody(K.units['K-001']!))) as Res & {
      body: { dueDate: string; issueDate: string };
    };
    expect(fresh.status).toBe(201);
    expect((await h.get(`/properties/${K.id}/invoices/${fresh.body.id}`, token)).body.isOverdue).toBe(false);
    await at('2027-01-25T10:00:00Z'); // 2027-01-25 IST: issue 01-10 + 15 = due 01-25 exactly
    expect(fresh.body.dueDate).toBe('2027-01-25');
    expect((await h.get(`/properties/${K.id}/invoices/${fresh.body.id}`, token)).body.isOverdue).toBe(false);
    await at('2027-01-26T10:00:00Z');
    expect((await h.get(`/properties/${K.id}/invoices/${fresh.body.id}`, token)).body.isOverdue).toBe(true);
  });
});

describe('BR-MNY-05 / BR-MNY-06 @concurrency the first postings of a new financial year', () => {
  it('BR-MNY-06: at 2027-03-31T20:00Z one property is still in FY 2026-27 and two are already in 2027-28, by their own timezone', async () => {
    await at('2027-03-31T20:00:00Z');
    const res: Record<string, { number: string; issueDate: string }> = {};
    const fixtures: Record<string, PropertyFixture> = {
      'Asia/Kolkata': K,
      'Pacific/Auckland': N,
      'America/Los_Angeles': L,
    };
    for (const tz of Object.keys(fixtures)) {
      const p = fixtures[tz]!;
      const r = (await postInvoice(h, token, p.id, unitBody(Object.values(p.units)[0]!))) as Res & {
        body: { number: string; issueDate: string };
      };
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      res[tz] = r.body;
    }
    expect(res['Asia/Kolkata']!.issueDate).toBe('2027-04-01');
    expect(res['Asia/Kolkata']!.number).toMatch(/\/2728\/000001$/);
    expect(res['Pacific/Auckland']!.issueDate).toBe('2027-04-01');
    expect(res['Pacific/Auckland']!.number).toMatch(/\/2728\/000001$/);
    expect(res['America/Los_Angeles']!.issueDate).toBe('2027-03-31');
    expect(res['America/Los_Angeles']!.number).toMatch(/\/2627\/00000[2-9]$/);
    await expectLedgerAndNumbering(h, [K.id, N.id, L.id], 'time zones');
  });

  it('ADR-0015 addendum B @concurrency: first postings of the new year in parallel on three properties open one series each and number from 1', async () => {
    const d0 = await deadlocks(h);
    const before = await rows<{ property_id: string; n: string }>(
      `SELECT property_id, count(*)::text AS n FROM receivables.number_series WHERE property_id = ANY($1::uuid[]) AND series = 'invoice' GROUP BY 1`,
      [[C2.id, C3.id, C5.id]],
    );
    expect(before.every((b) => b.n === '1')).toBe(true);
    const rs = (await Promise.all([
      ...codes('B', 20)
        .slice(0, 15)
        .map((c) => postInvoice(h, token, C2.id, unitBody(C2.units[c]!))),
      ...codes('C', 20)
        .slice(0, 15)
        .map((c) => postInvoice(h, token, C3.id, unitBody(C3.units[c]!))),
      ...codes('E', 25).map((c) => postInvoice(h, token, C5.id, unitBody(C5.units[c]!))),
    ])) as Res[];
    no5xx(rs);
    expect(
      rs.every((r) => r.status === 201 || (r.status === 409 && r.body.error?.code === 'CONFLICT')),
      tally(rs),
    ).toBe(true);
    expect(rs.filter((r) => r.status === 201).length, tally(rs)).toBeGreaterThan(0);
    const after = await rows<{ property_id: string; fy: number; n: string }>(
      `SELECT property_id, financial_year AS fy, count(*)::text AS n FROM receivables.number_series
        WHERE property_id = ANY($1::uuid[]) AND series = 'invoice' GROUP BY 1, 2`,
      [[C2.id, C3.id, C5.id]],
    );
    expect(after.length).toBe(6); // 2026 and 2027, once each, per property
    expect(after.every((r) => r.n === '1')).toBe(true);
    const y = await rows<{ prefix: string; property_id: string }>(
      `SELECT prefix, property_id FROM receivables.number_series WHERE property_id = ANY($1::uuid[]) AND financial_year = 2027 AND series = 'invoice'`,
      [[C2.id, C3.id, C5.id]],
    );
    expect(y.find((s) => s.property_id === C2.id)!.prefix).toBe('CA');
    expect(y.find((s) => s.property_id === C3.id)!.prefix).toBe('CB');
    await expectLedgerAndNumbering(h, [C2.id, C3.id, C5.id], 'new year storm');
    expect(await deadlocks(h)).toBe(d0);
  });
});
