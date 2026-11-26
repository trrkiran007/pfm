import { describe, expect, it } from 'vitest';
import type { TenantRole } from '@propsquare/shared-kernel';
import { allocate, type AllocationInvoice } from './allocation';
import { LEDGER_ENTRY_TYPES } from './ledger';
import {
  decidableApprovals,
  firstFreeReceiptPrefix,
  PAYMENT_LEDGER_ENTRY_TYPES,
  paymentEffects,
  RECEIPT_SERIES,
  type SettledInvoice,
} from './payment-posting';

/**
 * I5 slice 2 (BR-PAY-04, BR-PAY-06, BR-PAY-07, BR-PAY-08, BR-MNY-04, RCT-02, OQ-07, OQ-71, OQ-105, OQ-106, OQ-114): what posting
 * an offline payment does to the invoices it settles and to the ledger, who may decide its approvals, and the default receipt
 * prefix. Pure and deterministic; bigint paise; synthetic ids only.
 */
const inv = (id: string, total: bigint, paid = 0n, state: SettledInvoice['state'] = 'posted'): SettledInvoice => ({
  invoiceId: id,
  totalMinor: total,
  paidMinor: paid,
  state,
});
const allocInv = (id: string, due: string, total: bigint, settled = 0n): AllocationInvoice => ({
  invoiceId: id,
  numberOrder: 1,
  dueDate: due as AllocationInvoice['dueDate'],
  totalMinor: total,
  settledMinor: settled,
  lines: [{ lineId: `${id}-l1`, kind: 'charge', position: 1, priority: 1, amountMinor: total }],
});

describe('BR-PAY-04 / BR-MNY-04 payment effects on invoices and the ledger', () => {
  it('BR-PAY-04: a payment that covers one invoice fully and another in part pays the first and part-pays the second', () => {
    const allocation = allocate(150_000n, [
      allocInv('a', '2026-10-01', 100_000n),
      allocInv('b', '2026-11-01', 100_000n),
    ]);
    if (!allocation.ok) throw new Error('allocation');
    const r = paymentEffects({
      amountMinor: 150_000n,
      allocation: allocation.value,
      invoices: [inv('a', 100_000n), inv('b', 100_000n)],
    });
    expect(r.ok && r.value).toEqual({
      invoices: [
        { invoiceId: 'a', amountMinor: 100_000n, paidAfterMinor: 100_000n, stateAfter: 'paid' },
        { invoiceId: 'b', amountMinor: 50_000n, paidAfterMinor: 50_000n, stateAfter: 'partially_paid' },
      ],
      allocatedMinor: 150_000n,
      advanceMinor: 0n,
      ledger: { balanceDelta: -150_000n, advanceDelta: 0n },
    });
  });

  it('OQ-71 / BR-MNY-04: a remainder becomes advance in the same ledger row (dues down, advance up)', () => {
    const allocation = allocate(130_000n, [allocInv('a', '2026-10-01', 100_000n)]);
    if (!allocation.ok) throw new Error('allocation');
    const r = paymentEffects({ amountMinor: 130_000n, allocation: allocation.value, invoices: [inv('a', 100_000n)] });
    expect(r.ok && r.value.ledger).toEqual({ balanceDelta: -100_000n, advanceDelta: 30_000n });
    expect(r.ok && r.value.advanceMinor).toBe(30_000n);
  });

  it('OQ-71: a payment with nothing open is all advance; no invoice moves', () => {
    const r = paymentEffects({ amountMinor: 5_000n, allocation: { invoices: [], advanceMinor: 5_000n }, invoices: [] });
    expect(r.ok && r.value).toEqual({
      invoices: [],
      allocatedMinor: 0n,
      advanceMinor: 5_000n,
      ledger: { balanceDelta: 0n, advanceDelta: 5_000n },
    });
  });

  it('ADR-0011: a partially paid invoice that receives the rest becomes paid', () => {
    const r = paymentEffects({
      amountMinor: 40_000n,
      allocation: { invoices: [{ invoiceId: 'a', amountMinor: 40_000n, lines: [] }], advanceMinor: 0n },
      invoices: [inv('a', 100_000n, 60_000n, 'partially_paid')],
    });
    expect(r.ok && r.value.invoices).toEqual([
      { invoiceId: 'a', amountMinor: 40_000n, paidAfterMinor: 100_000n, stateAfter: 'paid' },
    ]);
  });

  it('BR-MNY-04: an allocation beyond what is open is refused, never clamped', () => {
    const r = paymentEffects({
      amountMinor: 50_000n,
      allocation: { invoices: [{ invoiceId: 'a', amountMinor: 50_000n, lines: [] }], advanceMinor: 0n },
      invoices: [inv('a', 100_000n, 60_000n, 'partially_paid')],
    });
    expect(r.ok).toBe(false);
  });

  it('BR-MNY-04: allocations and advance that do not add up to the payment are refused', () => {
    const r = paymentEffects({
      amountMinor: 50_000n,
      allocation: { invoices: [{ invoiceId: 'a', amountMinor: 30_000n, lines: [] }], advanceMinor: 10_000n },
      invoices: [inv('a', 100_000n)],
    });
    expect(r.ok).toBe(false);
  });

  it('ADR-0011: an invoice that is not open (paid, cancelled or draft) cannot take an allocation (INVALID_STATE)', () => {
    for (const state of ['paid', 'cancelled', 'draft'] as const) {
      const r = paymentEffects({
        amountMinor: 1n,
        allocation: { invoices: [{ invoiceId: 'a', amountMinor: 1n, lines: [] }], advanceMinor: 0n },
        invoices: [inv('a', 100_000n, state === 'paid' ? 100_000n : 0n, state)],
      });
      expect(r.ok, state).toBe(false);
      if (!r.ok) expect(r.error.code, state).toBe('INVALID_STATE');
    }
  });

  it('BR-MNY-04: an allocation to an invoice the payer does not have is refused', () => {
    const r = paymentEffects({
      amountMinor: 1n,
      allocation: { invoices: [{ invoiceId: 'x', amountMinor: 1n, lines: [] }], advanceMinor: 0n },
      invoices: [inv('a', 100_000n)],
    });
    expect(r.ok).toBe(false);
  });

  it('BR-MNY-01: a payment of zero or a JavaScript number is refused', () => {
    expect(paymentEffects({ amountMinor: 0n, allocation: { invoices: [], advanceMinor: 0n }, invoices: [] }).ok).toBe(
      false,
    );
    expect(
      paymentEffects({
        amountMinor: 5 as unknown as bigint,
        allocation: { invoices: [], advanceMinor: 5n },
        invoices: [],
      }).ok,
    ).toBe(false);
  });

  it('BR-MNY-04: a zero allocation to an invoice is refused (an allocation always moves money)', () => {
    const r = paymentEffects({
      amountMinor: 10n,
      allocation: { invoices: [{ invoiceId: 'a', amountMinor: 0n, lines: [] }], advanceMinor: 10n },
      invoices: [inv('a', 100n)],
    });
    expect(r.ok).toBe(false);
  });
});

describe('OQ-07 / OQ-105 / OQ-106 decidable approvals (every role the decider holds, never the recorder)', () => {
  const RECORDER = 'user-recorder';
  const DECIDER = 'user-decider';
  const decide = (roles: TenantRole[], pending: ('cash_limit' | 'backdate')[], kind?: 'cash_limit' | 'backdate') =>
    decidableApprovals({ pending, deciderRoles: roles, deciderId: DECIDER, recordedBy: RECORDER, kind });

  it('BR-PAY-07: an accountant decides the cash-limit approval', () => {
    const r = decide(['ACCOUNTANT'], ['cash_limit']);
    expect(r.ok && r.value).toEqual(['cash_limit']);
  });

  it('BR-PAY-06 / OQ-106: a property manager or tenant admin decides the back-dating approval, an accountant does not', () => {
    expect(decide(['PROPERTY_MANAGER'], ['backdate']).ok).toBe(true);
    expect(decide(['TENANT_ADMIN'], ['backdate']).ok).toBe(true);
    const r = decide(['ACCOUNTANT'], ['backdate']);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('FORBIDDEN');
  });

  it('OQ-07: a payment needing both approvals: an accountant decides only the cash limit, a manager only the back-dating', () => {
    const acc = decide(['ACCOUNTANT'], ['cash_limit', 'backdate']);
    expect(acc.ok && acc.value).toEqual(['cash_limit']);
    const pm = decide(['PROPERTY_MANAGER'], ['cash_limit', 'backdate']);
    expect(pm.ok && pm.value).toEqual(['backdate']);
  });

  it('I5 slice 1 note: a decider holding ACCOUNTANT and PROPERTY_MANAGER on the property decides both', () => {
    const r = decide(['ACCOUNTANT', 'PROPERTY_MANAGER'], ['cash_limit', 'backdate']);
    expect(r.ok && r.value).toEqual(['cash_limit', 'backdate']);
  });

  it('OQ-07: naming one kind decides only that kind; a kind that is not pending is INVALID_STATE', () => {
    const r = decide(['ACCOUNTANT', 'PROPERTY_MANAGER'], ['cash_limit', 'backdate'], 'backdate');
    expect(r.ok && r.value).toEqual(['backdate']);
    const missing = decide(['ACCOUNTANT'], ['backdate'], 'cash_limit');
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('INVALID_STATE');
  });

  it('OQ-106: the recorder never decides, whatever roles they hold', () => {
    const r = decidableApprovals({
      pending: ['cash_limit', 'backdate'],
      deciderRoles: ['TENANT_ADMIN', 'ACCOUNTANT'],
      deciderId: RECORDER,
      recordedBy: RECORDER,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('FORBIDDEN');
  });

  it('OQ-07: nothing pending is INVALID_STATE', () => {
    const r = decide(['ACCOUNTANT'], []);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
  });

  it('BR-PAY-07: front desk, auditor and consumer decide nothing (FORBIDDEN)', () => {
    for (const role of ['FRONT_DESK', 'AUDITOR', 'CONSUMER'] as const) {
      const r = decide([role], ['cash_limit', 'backdate']);
      expect(r.ok, role).toBe(false);
      if (!r.ok) expect(r.error.code, role).toBe('FORBIDDEN');
    }
  });
});

describe('RCT-02 / OQ-83 receipt series', () => {
  it('RCT-02: the receipt series kind is `receipt`', () => {
    expect(RECEIPT_SERIES).toBe('receipt');
  });

  it('OQ-83: the default receipt prefix is the first free of RCT, RCT2 to RCT9, RC10 to RC99', () => {
    expect(firstFreeReceiptPrefix(new Set())).toBe('RCT');
    expect(firstFreeReceiptPrefix(new Set(['RCT']))).toBe('RCT2');
    expect(firstFreeReceiptPrefix(new Set(['RCT', ...Array.from({ length: 8 }, (_, i) => `RCT${i + 2}`)]))).toBe(
      'RC10',
    );
    const all = new Set([
      'RCT',
      ...Array.from({ length: 8 }, (_, i) => `RCT${i + 2}`),
      ...Array.from({ length: 90 }, (_, i) => `RC${i + 10}`),
    ]);
    expect(firstFreeReceiptPrefix(all)).toBeNull();
  });

  it('OQ-69: every default receipt prefix is a valid prefix of at most four characters', () => {
    const seen = new Set<string>();
    for (let p = firstFreeReceiptPrefix(seen); p !== null; p = firstFreeReceiptPrefix(seen)) {
      expect(p).toMatch(/^[A-Z0-9-]{1,4}$/);
      seen.add(p);
    }
    expect(seen.size).toBe(99);
  });
});

describe('ADR-0015 payment ledger entry types (slices 2, 3 and 5), kept apart from the I4 list', () => {
  it('BR-MNY-03: the payment kinds are payment_received, payment_reversed, cheque_bounced and allocation_cleared', () => {
    expect([...PAYMENT_LEDGER_ENTRY_TYPES]).toEqual([
      'payment_received',
      'payment_reversed',
      'cheque_bounced',
      'allocation_cleared',
    ]);
    for (const t of PAYMENT_LEDGER_ENTRY_TYPES)
      expect((LEDGER_ENTRY_TYPES as readonly string[]).includes(t)).toBe(false);
  });
});
