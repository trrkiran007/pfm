import { describe, expect, it } from 'vitest';
import { parseLocalDate } from '@propsquare/shared-kernel';
import { INVOICE_STATES, invoiceMachine, isOverdue, type InvoiceState } from './invoice-machine';

/** ADR-0011 invoice settlement machine. Only the listed transitions are legal; anything else is INVALID_STATE (409). */
const LEGAL: [InvoiceState, InvoiceState][] = [
  ['draft', 'posted'],
  ['posted', 'partially_paid'],
  ['posted', 'paid'],
  ['posted', 'cancelled'],
  ['partially_paid', 'paid'],
  ['partially_paid', 'posted'],
  ['paid', 'partially_paid'],
  ['paid', 'posted'],
];

const ALL_PAIRS: [InvoiceState, InvoiceState][] = INVOICE_STATES.flatMap((from) =>
  INVOICE_STATES.map((to) => [from, to] as [InvoiceState, InvoiceState]),
);
const ILLEGAL = ALL_PAIRS.filter(([from, to]) => !LEGAL.some(([f, t]) => f === from && t === to));

describe('BR-MNY-03 / ADR-0011 invoice machine: each legal transition', () => {
  it.each(LEGAL)('ADR-0011: %s -> %s is legal', (from, to) => {
    expect(invoiceMachine.canTransition(from, to)).toBe(true);
    const r = invoiceMachine.transition(from, to);
    expect(r).toEqual({ ok: true, value: to });
  });
});

describe('BR-MNY-03 / ADR-0011 invoice machine: each illegal transition is INVALID_STATE', () => {
  it.each(ILLEGAL)('ADR-0011: %s -> %s is refused with INVALID_STATE', (from, to) => {
    expect(invoiceMachine.canTransition(from, to)).toBe(false);
    const r = invoiceMachine.transition(from, to);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
  });

  it('ADR-0011: cancelled is terminal', () => {
    expect(invoiceMachine.isTerminal('cancelled')).toBe(true);
    expect(invoiceMachine.allowedFrom('cancelled')).toEqual([]);
  });

  it('BIL-09: there is no overdue state; overdue is computed, never a status', () => {
    expect(INVOICE_STATES as readonly string[]).not.toContain('overdue');
  });
});

describe('BR-BIL-06 isOverdue is computed from the due date and the property-local day', () => {
  const due = parseLocalDate('2026-11-23');

  it('BR-BIL-06: not overdue on the due date itself', () => {
    expect(isOverdue(due, parseLocalDate('2026-11-23'), 'posted')).toBe(false);
  });

  it('BR-BIL-06: overdue from the start of the day after the due date', () => {
    expect(isOverdue(due, parseLocalDate('2026-11-24'), 'posted')).toBe(true);
  });

  it('BR-BIL-06: a partially paid past-due invoice is overdue', () => {
    expect(isOverdue(due, parseLocalDate('2026-11-30'), 'partially_paid')).toBe(true);
  });

  it('BR-BIL-06: a paid or cancelled invoice is never overdue', () => {
    expect(isOverdue(due, parseLocalDate('2026-11-30'), 'paid')).toBe(false);
    expect(isOverdue(due, parseLocalDate('2026-11-30'), 'cancelled')).toBe(false);
  });

  it('BR-BIL-06: a draft is never overdue', () => {
    expect(isOverdue(due, parseLocalDate('2026-11-30'), 'draft')).toBe(false);
  });
});
