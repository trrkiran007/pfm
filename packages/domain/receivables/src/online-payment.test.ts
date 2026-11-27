import type { LocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { allocate, validateManualAllocation, type AllocationInvoice } from './allocation';
import {
  gatewayOutcomeOf,
  MAX_ORDER_INVOICES,
  onlineOutcomeTransition,
  openAmountOf,
  orderAmount,
  paidMeanwhileSplit,
  type OrderInvoice,
} from './online-payment';

/**
 * I5 slice 4 (PAY-01, PAY-02, PAY-03, BR-PAY-01, BR-PAY-02, BR-PAY-03, OQ-08, OQ-102, OQ-111, OQ-132; ADR-0011): the online
 * order amount, the open amount that counts what cheques hold provisionally, the gateway outcome through the online payment
 * machine, and the paid-meanwhile split. Pure; money is bigint paise (BR-MNY-01).
 */
const ACCOUNT = '0196f4e0-0000-7000-8000-0000000000a1';
const OTHER_ACCOUNT = '0196f4e0-0000-7000-8000-0000000000a2';
const inv = (id: string, over: Partial<OrderInvoice> = {}): OrderInvoice => ({
  invoiceId: id,
  accountId: ACCOUNT,
  state: 'posted',
  totalMinor: 118_000n,
  paidMinor: 0n,
  heldMinor: 0n,
  ...over,
});
const A = '0196f4e0-0000-7000-8000-000000000001';
const B = '0196f4e0-0000-7000-8000-000000000002';
const order = (over: Partial<Parameters<typeof orderAmount>[0]> = {}) =>
  orderAmount({
    invoices: [inv(A), inv(B, { paidMinor: 18_000n })],
    requestedMinor: null,
    partialPaymentsEnabled: false,
    partialMinimumMinor: null,
    ...over,
  });

describe('OQ-132 / OQ-05 the open amount of an invoice counts what cheques hold provisionally', () => {
  it('OQ-132: open is the total less what is paid and what live provisional cheque allocations hold', () => {
    expect(openAmountOf({ totalMinor: 118_000n, paidMinor: 18_000n, heldMinor: 50_000n })).toBe(50_000n);
  });

  it('OQ-132: an invoice wholly held by a cheque has nothing open; never negative', () => {
    expect(openAmountOf({ totalMinor: 118_000n, paidMinor: 0n, heldMinor: 118_000n })).toBe(0n);
    expect(openAmountOf({ totalMinor: 118_000n, paidMinor: 100_000n, heldMinor: 50_000n })).toBe(0n);
  });

  it('OQ-132 (offline path): an offline allocation oldest due first takes only what the cheque does not hold', () => {
    // The allocation reads the held amount as settled (allocationInvoiceOf adds it), so a cash payment gets only the rest.
    const held: AllocationInvoice = {
      invoiceId: A,
      numberOrder: 1,
      dueDate: '2026-12-01' as LocalDate,
      totalMinor: 118_000n,
      settledMinor: 0n + 100_000n,
      lines: [{ lineId: 'l1', kind: 'charge', position: 1, amountMinor: 118_000n }],
    };
    const r = allocate(50_000n, [held]);
    expect(r.ok && r.value).toEqual({
      invoices: [{ invoiceId: A, amountMinor: 18_000n, lines: [{ lineId: 'l1', amountMinor: 18_000n }] }],
      advanceMinor: 32_000n,
    });
  });

  it('OQ-132 (offline path): a manual offline allocation above what the cheque leaves open is refused', () => {
    const held: AllocationInvoice = {
      invoiceId: A,
      numberOrder: 1,
      dueDate: '2026-12-01' as LocalDate,
      totalMinor: 118_000n,
      settledMinor: 100_000n,
      lines: [{ lineId: 'l1', kind: 'charge', position: 1, amountMinor: 118_000n }],
    };
    const r = validateManualAllocation({
      amountMinor: 50_000n,
      invoices: [held],
      requested: [{ invoiceId: A, amountMinor: 20_000n }],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
  });
});

describe('BR-PAY-01 / OQ-08 / OQ-111 / OQ-102 the amount of an online order', () => {
  it('BR-PAY-01: partial payment off, no amount named: the order is for exactly the open total of the chosen invoices', () => {
    const r = order();
    expect(r.ok && r.value).toEqual({
      accountId: ACCOUNT,
      amountMinor: 218_000n,
      openTotalMinor: 218_000n,
      invoiceIds: [A, B],
    });
  });

  it('BR-PAY-01: partial payment off, the open total named: accepted', () => {
    expect(order({ requestedMinor: 218_000n }).ok).toBe(true);
  });

  it('BR-PAY-01: partial payment off, any other amount is VALIDATION_FAILED on amountMinor', () => {
    for (const requestedMinor of [217_999n, 218_001n, 1n]) {
      const r = order({ requestedMinor });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe('VALIDATION_FAILED');
        expect(r.error.details?.[0]).toMatchObject({ field: 'amountMinor' });
      }
    }
  });

  it('PAY-02 / OQ-111: partial payment on with no minimum configured: any whole amount from 1 paise to the open total', () => {
    for (const requestedMinor of [1n, 100_000n, 218_000n])
      expect(order({ partialPaymentsEnabled: true, requestedMinor }).ok).toBe(true);
    for (const requestedMinor of [0n, -5n, 218_001n]) {
      const r = order({ partialPaymentsEnabled: true, requestedMinor });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
    }
  });

  it('PAY-02 / OQ-08: partial payment on with a minimum: from the minimum to the open total', () => {
    const on = { partialPaymentsEnabled: true, partialMinimumMinor: 50_000n };
    expect(order({ ...on, requestedMinor: 50_000n }).ok).toBe(true);
    expect(order({ ...on, requestedMinor: 49_999n }).ok).toBe(false);
    expect(order({ ...on, requestedMinor: 218_000n }).ok).toBe(true);
  });

  it('PAY-02 / OQ-08: a minimum above the open total still lets the payer pay the whole open total, and nothing less', () => {
    const on = { partialPaymentsEnabled: true, partialMinimumMinor: 500_000n };
    expect(order({ ...on, requestedMinor: 218_000n }).ok).toBe(true);
    expect(order({ ...on, requestedMinor: 217_000n }).ok).toBe(false);
  });

  it('PAY-02: partial payment on with no amount named pays the open total', () => {
    const r = order({ partialPaymentsEnabled: true, partialMinimumMinor: 50_000n });
    expect(r.ok && r.value.amountMinor).toBe(218_000n);
  });

  it('OQ-102: invoices of two billable accounts in one order are VALIDATION_FAILED on invoiceIds', () => {
    const r = order({ invoices: [inv(A), inv(B, { accountId: OTHER_ACCOUNT })] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'invoiceIds' }] });
  });

  it('PAY-01: no invoice, a repeated invoice, or more than the cap is VALIDATION_FAILED on invoiceIds', () => {
    for (const invoices of [
      [],
      [inv(A), inv(A)],
      Array.from({ length: MAX_ORDER_INVOICES + 1 }, (_, i) => inv(`x-${i}`)),
    ]) {
      const r = order({ invoices });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'invoiceIds' }] });
    }
  });

  it('ADR-0011: an invoice that is not posted or partially paid (draft, paid, cancelled) is INVALID_STATE', () => {
    for (const state of ['draft', 'paid', 'cancelled'] as const) {
      const r = order({ invoices: [inv(A), inv(B, { state })] });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
    }
  });

  it('OQ-132: an invoice wholly held by a cheque has nothing to pay online: INVALID_STATE; the held part is not in the total', () => {
    const held = order({ invoices: [inv(A, { heldMinor: 118_000n })] });
    expect(held.ok).toBe(false);
    if (!held.ok) expect(held.error.code).toBe('INVALID_STATE');
    const part = order({ invoices: [inv(A, { heldMinor: 18_000n })] });
    expect(part.ok && part.value.amountMinor).toBe(100_000n);
  });

  it('BR-MNY-01: a requested amount that is not bigint paise in range is VALIDATION_FAILED', () => {
    const r = order({ partialPaymentsEnabled: true, requestedMinor: 9_007_199_254_740_992n });
    expect(r.ok).toBe(false);
  });
});

describe('PAY-03 / BR-PAY-01 the gateway outcome through the online payment machine (ADR-0011)', () => {
  it('PAY-03: captured is success, failed is failed; every other gateway status changes nothing', () => {
    expect(gatewayOutcomeOf('captured')).toBe('success');
    expect(gatewayOutcomeOf('failed')).toBe('failed');
    for (const s of ['created', 'authorized', 'refunded', 'unknown', ''] as const)
      expect(gatewayOutcomeOf(s)).toBeNull();
  });

  it('ADR-0011: initiated moves to success or failed', () => {
    expect(onlineOutcomeTransition({ channel: 'online', state: 'initiated' }, 'success')).toEqual({
      ok: true,
      value: 'success',
    });
    expect(onlineOutcomeTransition({ channel: 'online', state: 'initiated' }, 'failed')).toEqual({
      ok: true,
      value: 'failed',
    });
  });

  it('ADR-0011: success, failed and reversed take no gateway outcome (INVALID_STATE)', () => {
    for (const state of ['success', 'failed', 'reversed'] as const)
      for (const outcome of ['success', 'failed'] as const) {
        const r = onlineOutcomeTransition({ channel: 'online', state }, outcome);
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
      }
  });

  it('ADR-0011: an offline payment never takes a gateway outcome (INVALID_STATE)', () => {
    const r = onlineOutcomeTransition({ channel: 'offline', state: 'success' }, 'success');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
  });
});

describe('BR-PAY-03 what an online payment no longer fits at application time becomes advance', () => {
  const at = (id: string, settled: bigint, due = '2026-12-01'): AllocationInvoice => ({
    invoiceId: id,
    numberOrder: id === A ? 1 : 2,
    dueDate: due as LocalDate,
    totalMinor: 118_000n,
    settledMinor: settled,
    lines: [{ lineId: `${id}-l`, kind: 'charge', position: 1, amountMinor: 118_000n }],
  });

  it('BR-PAY-03: nothing paid meanwhile: the payment settles its invoices oldest due first; nothing goes to advance', () => {
    const r = paidMeanwhileSplit(236_000n, [at(B, 0n, '2026-12-05'), at(A, 0n)]);
    expect(r.ok && r.value.paidMeanwhileMinor).toBe(0n);
    expect(r.ok && r.value.allocation.invoices.map((i) => [i.invoiceId, i.amountMinor])).toEqual([
      [A, 118_000n],
      [B, 118_000n],
    ]);
  });

  it('BR-PAY-03: an invoice paid meanwhile takes nothing; its share becomes a payment_overpayment advance', () => {
    const r = paidMeanwhileSplit(236_000n, [at(A, 118_000n), at(B, 0n)]);
    expect(r.ok && r.value.paidMeanwhileMinor).toBe(118_000n);
    expect(r.ok && r.value.allocation.advanceMinor).toBe(118_000n);
    expect(r.ok && r.value.allocation.invoices.map((i) => i.invoiceId)).toEqual([B]);
  });

  it('BR-PAY-03: an invoice partly paid meanwhile takes what is still open; the rest is advance', () => {
    const r = paidMeanwhileSplit(118_000n, [at(A, 18_000n)]);
    expect(r.ok && r.value).toMatchObject({ paidMeanwhileMinor: 18_000n, allocation: { advanceMinor: 18_000n } });
  });

  it('BR-PAY-03: every chosen invoice gone (paid or no longer open): the whole payment is advance', () => {
    const r = paidMeanwhileSplit(118_000n, []);
    expect(r.ok && r.value).toEqual({
      allocation: { invoices: [], advanceMinor: 118_000n },
      paidMeanwhileMinor: 118_000n,
    });
  });
});
