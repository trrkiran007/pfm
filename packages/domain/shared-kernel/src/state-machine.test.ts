import { describe, expect, it } from 'vitest';
import { defineStateMachine } from './state-machine';

type S = 'draft' | 'posted' | 'paid' | 'void';
const invoice = defineStateMachine<S>('Invoice', {
  draft: ['posted', 'void'],
  posted: ['paid', 'void'],
  paid: [],
  void: [],
});

describe('Section 12 state machines', () => {
  it('Section 12: legal transitions succeed', () => {
    expect(invoice.canTransition('draft', 'posted')).toBe(true);
    const r = invoice.transition('posted', 'paid');
    expect(r).toEqual({ ok: true, value: 'paid' });
  });

  it('Section 12: illegal transitions return INVALID_STATE with details', () => {
    const r = invoice.transition('paid', 'draft');
    expect(invoice.canTransition('paid', 'draft')).toBe(false);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('INVALID_STATE');
      expect(r.error.details).toEqual([{ entity: 'Invoice', from: 'paid', to: 'draft' }]);
    }
  });

  it('Section 12: self-transition is illegal unless listed', () => {
    expect(invoice.transition('draft', 'draft').ok).toBe(false);
  });

  it('Section 12: terminal states have no exits', () => {
    expect(invoice.isTerminal('paid')).toBe(true);
    expect(invoice.isTerminal('void')).toBe(true);
    expect(invoice.isTerminal('draft')).toBe(false);
    expect(invoice.allowedFrom('draft')).toEqual(['posted', 'void']);
    expect(invoice.allowedFrom('paid')).toEqual([]);
  });

  it('Section 12: exposes name and states; unknown source state yields no transitions', () => {
    expect(invoice.name).toBe('Invoice');
    expect(invoice.states).toEqual(['draft', 'posted', 'paid', 'void']);
    expect(invoice.canTransition('ghost' as S, 'draft')).toBe(false);
    expect(invoice.allowedFrom('ghost' as S)).toEqual([]);
    expect(invoice.transition('ghost' as S, 'draft').ok).toBe(false);
  });

  it('Section 12: a target that is not a defined state throws at definition time', () => {
    expect(() =>
      defineStateMachine('Bad', { a: ['b'], b: ['c'] } as unknown as Record<string, readonly string[]>),
    ).toThrow(/unknown state/);
  });

  it('Section 12: the machine is frozen', () => {
    expect(Object.isFrozen(invoice)).toBe(true);
  });
});
