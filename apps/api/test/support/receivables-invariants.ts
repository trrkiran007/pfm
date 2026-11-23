import { financialYearOf, type LocalDate } from '@propsquare/shared-kernel';
import { expect } from 'vitest';
import type { Harness } from './harness';

/**
 * Independent contract-tester support (I4 slice 1): the rules every final state of the collecting entities and number
 * series of a property must satisfy, read from the database with the container superuser (BR-RWA-02, OQ-67, OQ-69,
 * OQ-83, OQ-84).
 */
export const todayIst = (h: Harness): LocalDate => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(h.clock.now());
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}` as LocalDate;
};
export const fyYear = (date: LocalDate, month: number) => Number(financialYearOf(date, month).start.slice(0, 4));
const later = (x: string, y: string) => (x > y ? x : y);

const sqlOf = async <T extends Record<string, unknown>>(h: Harness, text: string, params: unknown[] = []) =>
  (await h.db.superPool.query(text, params)).rows as T[];

/** The rules every final state must satisfy, however the writes were ordered (BR-RWA-02, OQ-67, OQ-69, OQ-83, OQ-84). */
export async function expectInvariants(
  h: Harness,
  tenantId: string,
  properties: string[],
  label: string,
): Promise<void> {
  const today = todayIst(h);
  const entities = await sqlOf<{
    id: string;
    property_id: string;
    tax_registration: string | null;
    effective_from: string;
    effective_to: string | null;
    cancelled_at: Date | null;
  }>(
    h,
    `SELECT id, property_id, tax_registration, effective_from::text, effective_to::text, cancelled_at
       FROM receivables.collecting_entity WHERE tenant_id = $1 AND property_id = ANY($2)`,
    [tenantId, properties],
  );
  const series = await sqlOf<{
    id: string;
    property_id: string;
    collecting_entity_id: string;
    series: string;
    financial_year: number;
    prefix: string;
    tax_registration: string | null;
    retired_at: Date | null;
  }>(
    h,
    `SELECT id, property_id, collecting_entity_id, series, financial_year, prefix, tax_registration, retired_at
       FROM receivables.number_series WHERE tenant_id = $1 AND property_id = ANY($2)`,
    [tenantId, properties],
  );
  const settings = await sqlOf<{ property_id: string; month: number }>(
    h,
    `SELECT property_id, financial_year_start_month::int AS month FROM receivables.property_billing WHERE tenant_id = $1`,
    [tenantId],
  );
  const monthOf = (p: string) => settings.find((s) => s.property_id === p)?.month ?? 4;

  for (const p of properties) {
    const live = entities
      .filter((e) => e.property_id === p && e.cancelled_at === null)
      .sort((x, y) => x.effective_from.localeCompare(y.effective_from));
    // OQ-67: the live entities of a property chain without a gap or overlap and the last one is open.
    live.forEach((e, i) => {
      const next = live[i + 1];
      expect(e.effective_to, `${label}: ${p} entity ${i} ends where the next begins`).toBe(
        next ? next.effective_from : null,
      );
    });
    const month = monthOf(p);
    for (const e of live) {
      const current = fyYear(later(e.effective_from, today) as LocalDate, month);
      for (const kind of ['invoice', 'opening']) {
        const years = series
          .filter((s) => s.collecting_entity_id === e.id && s.series === kind && s.retired_at === null)
          .map((s) => s.financial_year)
          .sort();
        expect(years, `${label}: ${p} ${kind} years of a live entity (start month ${month})`).toContain(current);
        for (const y of years) expect([current, current + 1], `${label}: ${kind} year ${y}`).toContain(y);
        expect(new Set(years).size).toBe(years.length);
      }
      // The registration copy follows the entity.
      for (const s of series.filter((x) => x.collecting_entity_id === e.id))
        expect(s.tax_registration, `${label}: series copy of the registration`).toBe(e.tax_registration);
    }
    for (const e of entities.filter((x) => x.property_id === p && x.cancelled_at !== null))
      expect(
        series.filter((s) => s.collecting_entity_id === e.id && s.retired_at === null),
        `${label}: a cancelled change keeps no live series`,
      ).toEqual([]);
  }

  // OQ-69: in every year a registration prints one prefix once, across kinds, entities and properties, carried
  // prefixes included (a year without a row takes the prefix of the latest one, as an open or a first posting writes it).
  const claims = new Map<string, string[]>();
  for (const e of entities.filter((x) => x.cancelled_at === null)) {
    const month = monthOf(e.property_id);
    const current = fyYear(later(e.effective_from, today) as LocalDate, month);
    for (const y of [current, current + 1]) {
      const start = `${y}-${String(month).padStart(2, '0')}-01`;
      const end = financialYearOf(start as LocalDate, month).end;
      // The entity is in force on some day of the year y.
      if (e.effective_from > end || (e.effective_to !== null && e.effective_to <= start)) continue;
      for (const kind of ['invoice', 'opening']) {
        const own = series.filter((s) => s.collecting_entity_id === e.id && s.series === kind && s.retired_at === null);
        const exact = own.find((s) => s.financial_year === y);
        const latest = own.sort((x, z) => z.financial_year - x.financial_year)[0];
        const prefix = exact?.prefix ?? latest?.prefix;
        if (!prefix) continue;
        const k = `${e.tax_registration ?? ''}|${y}`;
        claims.set(k, [...(claims.get(k) ?? []), `${prefix} (${e.property_id.slice(-6)} ${kind})`]);
      }
    }
  }
  for (const [k, list] of claims) {
    const prefixes = list.map((x) => x.split(' ')[0]);
    expect(new Set(prefixes).size, `${label}: prefix printed twice in ${k}: ${list.join(', ')}`).toBe(prefixes.length);
  }
}

/**
 * M5 / BR-MNY-04 / BIL-12 / OQ-62 / OQ-74 (I4 slice 3): per account, the cached advance balance equals the sum of the
 * remainders of its live lots (a reversed opening lot counts nothing), and no remainder is negative; per invoice, the
 * amount paid equals the net of its credit applications (reversals are negative rows).
 */
export async function expectCreditInvariants(h: Harness, properties: string[], label: string): Promise<void> {
  const accounts = await sqlOf<{ id: string; advance: string; lots: string; min_remaining: string | null }>(
    h,
    `SELECT a.id, a.advance_balance_minor::text AS advance,
            COALESCE(sum(r.remaining) FILTER (WHERE NOT r.reversed), 0)::text AS lots,
            min(r.remaining)::text AS min_remaining
       FROM receivables.billable_account a
       LEFT JOIN (
         SELECT l.account_id, l.id, l.property_id,
                (l.original_minor - COALESCE((SELECT sum(c.amount_minor) FROM receivables.credit_application c
                                               WHERE c.lot_id = l.id), 0)) AS remaining,
                EXISTS (SELECT 1 FROM receivables.advance_credit_reversal v WHERE v.lot_id = l.id) AS reversed
           FROM receivables.advance_credit l) r ON r.account_id = a.id
      WHERE a.property_id = ANY($1::uuid[]) GROUP BY a.id`,
    [properties],
  );
  for (const a of accounts) {
    expect(a.advance, `${label}: account ${a.id} advance balance is the sum of its live lot remainders`).toBe(a.lots);
    expect(
      Number(a.min_remaining ?? 0),
      `${label}: account ${a.id} no lot remainder is negative`,
    ).toBeGreaterThanOrEqual(0);
  }
  const paid = await sqlOf<{ id: string; amount_paid: string; applied: string }>(
    h,
    `SELECT i.id, i.amount_paid_minor::text AS amount_paid, COALESCE(sum(c.amount_minor), 0)::text AS applied
       FROM receivables.invoice i LEFT JOIN receivables.credit_application c ON c.invoice_id = i.id
      WHERE i.property_id = ANY($1::uuid[]) GROUP BY i.id`,
    [properties],
  );
  for (const i of paid)
    expect(i.amount_paid, `${label}: invoice ${i.id} amount paid is the net of its credit applications`).toBe(
      i.applied,
    );
}
