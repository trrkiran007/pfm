import { describe, expect, it } from 'vitest';
import { parseLocalDate, type TenantRole } from '@propsquare/shared-kernel';
import {
  APPROVAL_KINDS,
  approvalsSatisfied,
  canDecideApproval,
  OFFLINE_MODES,
  planOfflinePayment,
  requireReason,
  type ApprovalKind,
  type OfflineMode,
} from './payment-approvals';

/**
 * QA probe, I5 slice 1 (BR-PAY-06, BR-PAY-07, OQ-07, OQ-105, OQ-106, PAY-07, review m1): an exhaustive small grid of recorder
 * role sets × modes × amounts around the cash limit × payment dates around the property-local today and the back-date limit,
 * against an oracle written here from the rulings:
 * - a future payment date is refused (BR-PAY-06); a date more than the limit back needs `backdate` (PM or TA, OQ-106);
 * - only front-desk cash above the limit needs `cash_limit` (BR-PAY-07, OQ-105), approved by an accountant;
 * - front desk records cash only (OQ-105); the recorder is planned as the highest-ranked role held (review m1; a FRONT_DESK and
 *   AUDITOR tie stays FRONT_DESK, the more restricted);
 * - both approvals may apply and each is needed (OQ-07(b)); the start state is pending_confirmation when any applies, else
 *   received for a cheque and success otherwise (ADR-0011);
 * - nobody approves what they recorded or requested (OQ-106, PAY-07).
 * Dates are computed here with our own calendar arithmetic. Synthetic values only.
 */
const MAX = 9_007_199_254_740_991n;

/** Our own day arithmetic on YYYY-MM-DD (UTC calendar, no library). */
function shift(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d) + days * 86_400_000);
  return t.toISOString().slice(0, 10);
}

const RANK: Record<TenantRole, number> = {
  TENANT_ADMIN: 50,
  PROPERTY_MANAGER: 40,
  ACCOUNTANT: 30,
  FRONT_DESK: 20,
  AUDITOR: 20,
  CONSUMER: 0,
};

function plannedAs(roles: readonly TenantRole[]): TenantRole | null {
  if (roles.length === 0) return null;
  const top = Math.max(...roles.map((r) => RANK[r]));
  const tied = roles.filter((r) => RANK[r] === top);
  return tied.includes('FRONT_DESK') ? 'FRONT_DESK' : tied[0]!;
}

interface Case {
  readonly roles: readonly TenantRole[];
  readonly mode: OfflineMode;
  readonly amount: bigint;
  readonly limit: bigint;
  readonly today: string;
  readonly offset: number;
  readonly backdateLimitDays: number;
}

type Outcome =
  | { readonly kind: 'error'; readonly codes: readonly string[] }
  | { readonly kind: 'ok'; readonly approvals: readonly ApprovalKind[]; readonly initialState: string };

function oracle(c: Case): Outcome {
  const errors: string[] = [];
  if (c.amount < 1n || c.amount > MAX) errors.push('VALIDATION_FAILED');
  if (c.limit < 0n || c.limit > MAX) errors.push('VALIDATION_FAILED');
  if (c.offset > 0) errors.push('VALIDATION_FAILED');
  const role = plannedAs(c.roles);
  if (role === null) errors.push('VALIDATION_FAILED');
  if (role === 'FRONT_DESK' && c.mode !== 'cash') errors.push('FORBIDDEN');
  if (errors.length > 0) return { kind: 'error', codes: errors };
  const approvals: ApprovalKind[] = [];
  if (role === 'FRONT_DESK' && c.mode === 'cash' && c.amount > c.limit) approvals.push('cash_limit');
  if (-c.offset > c.backdateLimitDays) approvals.push('backdate');
  const initialState = approvals.length > 0 ? 'pending_confirmation' : c.mode === 'cheque' ? 'received' : 'success';
  return { kind: 'ok', approvals: approvals.sort(), initialState };
}

// Consumer and auditor alone are not recorders of offline payments (the application refuses them by permission, slice 2); the
// grid uses the recording roles, alone and in the dual-role combinations review m1 is about.
const ROLE_SETS: readonly (readonly TenantRole[])[] = [
  ['FRONT_DESK'],
  ['ACCOUNTANT'],
  ['PROPERTY_MANAGER'],
  ['TENANT_ADMIN'],
  ['FRONT_DESK', 'ACCOUNTANT'],
  ['ACCOUNTANT', 'FRONT_DESK'],
  ['FRONT_DESK', 'AUDITOR'],
  ['AUDITOR', 'FRONT_DESK'],
  ['FRONT_DESK', 'PROPERTY_MANAGER'],
  ['FRONT_DESK', 'TENANT_ADMIN'],
  ['CONSUMER', 'FRONT_DESK'],
  ['FRONT_DESK', 'FRONT_DESK'],
  [],
];
const LIMITS = [0n, 2_000_000n, MAX, -1n];
const amountsAround = (limit: bigint): bigint[] =>
  [0n, 1n, limit - 1n, limit, limit + 1n, MAX, MAX + 1n].filter((v, i, all) => all.indexOf(v) === i);
const TODAYS = ['2026-11-26', '2024-02-29', '2027-01-01', '2026-03-31'];
const BACKDATE_LIMITS = [0, 30, 365];
const offsetsAround = (l: number): number[] =>
  [1, 0, -1, -(l - 1), -l, -(l + 1), -400].filter((v, i, all) => all.indexOf(v) === i && v <= 1);

function* cases(): Generator<Case> {
  for (const roles of ROLE_SETS)
    for (const mode of OFFLINE_MODES)
      for (const limit of LIMITS)
        for (const amount of amountsAround(limit))
          for (const today of TODAYS)
            for (const backdateLimitDays of BACKDATE_LIMITS)
              for (const offset of offsetsAround(backdateLimitDays))
                yield { roles, mode, amount, limit, today, offset, backdateLimitDays };
}

describe('BR-PAY-06 / BR-PAY-07 / OQ-07 / OQ-105 / review m1 QA probe: the approval plan grid', () => {
  it('BR-PAY-07: every grid case matches the oracle (role sets × modes × amounts × limits × dates)', () => {
    const mismatches: string[] = [];
    let n = 0;
    for (const c of cases()) {
      n += 1;
      const want = oracle(c);
      const got = planOfflinePayment({
        mode: c.mode,
        recorderRole: c.roles,
        amountMinor: c.amount,
        paymentDate: parseLocalDate(shift(c.today, c.offset)),
        today: parseLocalDate(c.today),
        frontDeskCashLimitMinor: c.limit,
        backdateLimitDays: c.backdateLimitDays,
      });
      const label = JSON.stringify(c, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v));
      if (want.kind === 'error') {
        if (got.ok)
          mismatches.push(`${label}: expected one of ${want.codes.join('/')}, got ${JSON.stringify(got.value)}`);
        else if (!want.codes.includes(got.error.code)) mismatches.push(`${label}: code ${got.error.code}`);
      } else if (!got.ok) {
        mismatches.push(`${label}: expected ok, got ${got.error.code}`);
      } else {
        const approvals = [...got.value.approvals].sort();
        if (
          JSON.stringify(approvals) !== JSON.stringify(want.approvals) ||
          got.value.initialState !== want.initialState
        )
          mismatches.push(`${label}: got ${JSON.stringify(got.value)}`);
      }
    }
    expect(n).toBeGreaterThan(10_000);
    expect(mismatches.slice(0, 10)).toEqual([]);
  });

  it('BR-PAY-07 / review m1: a single string role and a one-element list plan identically', () => {
    for (const role of ['FRONT_DESK', 'ACCOUNTANT', 'PROPERTY_MANAGER', 'TENANT_ADMIN'] as const)
      for (const amount of [1n, 2_000_000n, 2_000_001n]) {
        const base = {
          mode: 'cash' as const,
          amountMinor: amount,
          paymentDate: parseLocalDate('2026-10-01'),
          today: parseLocalDate('2026-11-26'),
          frontDeskCashLimitMinor: 2_000_000n,
          backdateLimitDays: 30,
        };
        expect(planOfflinePayment({ ...base, recorderRole: role })).toEqual(
          planOfflinePayment({ ...base, recorderRole: [role] }),
        );
      }
  });

  it('BR-PAY-06: the back-date boundary is exact at the limit (30 days back needs nothing, 31 needs backdate) across a month and a leap day', () => {
    for (const [today, atLimit, beyond] of [
      ['2026-11-26', '2026-10-27', '2026-10-26'],
      ['2024-03-30', '2024-02-29', '2024-02-28'],
      ['2027-01-15', '2026-12-16', '2026-12-15'],
    ] as const) {
      const p = (date: string) =>
        planOfflinePayment({
          mode: 'bank_transfer',
          recorderRole: 'ACCOUNTANT',
          amountMinor: 100n,
          paymentDate: parseLocalDate(date),
          today: parseLocalDate(today),
          frontDeskCashLimitMinor: 2_000_000n,
          backdateLimitDays: 30,
        });
      expect(p(atLimit), `${today} ${atLimit}`).toEqual({
        ok: true,
        value: { approvals: [], initialState: 'success' },
      });
      expect(p(beyond), `${today} ${beyond}`).toEqual({
        ok: true,
        value: { approvals: ['backdate'], initialState: 'pending_confirmation' },
      });
      expect(p(shift(today, 1)).ok, `${today} tomorrow`).toBe(false);
    }
  });

  it('OQ-105: front desk holding FRONT_DESK twice or with CONSUMER stays front desk: cheque refused, cash above the limit waits', () => {
    for (const roles of [
      ['FRONT_DESK', 'FRONT_DESK'],
      ['CONSUMER', 'FRONT_DESK'],
    ] as const) {
      const base = {
        recorderRole: roles,
        paymentDate: parseLocalDate('2026-11-26'),
        today: parseLocalDate('2026-11-26'),
        frontDeskCashLimitMinor: 2_000_000n,
        backdateLimitDays: 30,
      };
      const cheque = planOfflinePayment({ ...base, mode: 'cheque', amountMinor: 1n });
      expect(cheque.ok).toBe(false);
      if (!cheque.ok) expect(cheque.error.code).toBe('FORBIDDEN');
      expect(planOfflinePayment({ ...base, mode: 'cash', amountMinor: 2_000_001n })).toEqual({
        ok: true,
        value: { approvals: ['cash_limit'], initialState: 'pending_confirmation' },
      });
    }
  });

  it('BR-PAY-06 / BR-PAY-07: number money and non-bigint limits are refused, never coerced', () => {
    const base = {
      mode: 'cash' as const,
      recorderRole: 'FRONT_DESK' as const,
      paymentDate: parseLocalDate('2026-11-26'),
      today: parseLocalDate('2026-11-26'),
      backdateLimitDays: 30,
    };
    for (const bad of [100, 1.5, '100', null, undefined, Number.NaN])
      expect(
        planOfflinePayment({ ...base, amountMinor: bad as never, frontDeskCashLimitMinor: 2_000_000n }).ok,
        String(bad),
      ).toBe(false);
    for (const bad of [2_000_000, '2000000', null, Number.POSITIVE_INFINITY])
      expect(
        planOfflinePayment({ ...base, amountMinor: 1n, frontDeskCashLimitMinor: bad as never }).ok,
        String(bad),
      ).toBe(false);
  });
});

describe('OQ-106 / BR-PAY-07 / PAY-07 QA probe: who decides an approval', () => {
  const ROLES: readonly TenantRole[] = [
    'TENANT_ADMIN',
    'PROPERTY_MANAGER',
    'ACCOUNTANT',
    'FRONT_DESK',
    'AUDITOR',
    'CONSUMER',
  ];
  const APPROVERS: Record<ApprovalKind, readonly TenantRole[]> = {
    cash_limit: ['ACCOUNTANT'],
    backdate: ['PROPERTY_MANAGER', 'TENANT_ADMIN'],
    reversal: ['PROPERTY_MANAGER', 'TENANT_ADMIN'],
  };

  it('OQ-106: every kind × role × (self, other) matches the ruling; self-approval is FORBIDDEN for every role', () => {
    for (const kind of APPROVAL_KINDS)
      for (const role of ROLES)
        for (const self of [true, false]) {
          const r = canDecideApproval(kind, { role, userId: 'user-a' }, { recordedBy: self ? 'user-a' : 'user-b' });
          const allowed = !self && APPROVERS[kind].includes(role);
          expect(r.ok, `${kind} ${role} self=${self}`).toBe(allowed);
          if (!r.ok) expect(r.error.code).toBe('FORBIDDEN');
        }
  });
});

describe('OQ-07(b) QA probe: every required approval is needed', () => {
  const subsets = (xs: readonly ApprovalKind[]): ApprovalKind[][] =>
    xs.reduce<ApprovalKind[][]>((acc, x) => acc.concat(acc.map((s) => [...s, x])), [[]]);

  it('OQ-07: approvalsSatisfied is exactly "required ⊆ granted" over every pair of subsets', () => {
    for (const required of subsets(APPROVAL_KINDS))
      for (const granted of subsets(APPROVAL_KINDS))
        expect(approvalsSatisfied(required, granted), `${required} | ${granted}`).toBe(
          required.every((k) => granted.includes(k)),
        );
  });
});

describe('OQ-07(a) QA probe: a rejection needs a reason', () => {
  it('OQ-07: blank, whitespace-only, over-long and non-string reasons are refused; a padded valid reason is trimmed', () => {
    for (const bad of ['', ' ', '\t\n', 'x'.repeat(501), ` ${'x'.repeat(501)} `, null, undefined, 42, ['no']])
      expect(requireReason(bad).ok, JSON.stringify(bad)).toBe(false);
    expect(requireReason('  bank refused  ')).toEqual({ ok: true, value: 'bank refused' });
    expect(requireReason(` ${'x'.repeat(500)} `)).toEqual({ ok: true, value: 'x'.repeat(500) });
    expect(requireReason('x')).toEqual({ ok: true, value: 'x' });
  });
});
