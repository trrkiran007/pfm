import { describe, expect, it } from 'vitest';
import { captureMethodReview } from './convenience-fee';

/**
 * I5 slice 9 fix (PAY-09, coordinator default C1, 2026-11-29): an order whose payer bore a fee was opened for one method (the
 * checkout is restricted to it). A capture by another method still posts as usual (captured money always reaches the ledger,
 * OQ-142) and is marked `method_mismatch` for review; the fee is never rewritten. Pure.
 */
describe('PAY-09 C1 capture by another method', () => {
  it('C1: a capture by the method the fee was computed for needs no review', () => {
    for (const m of ['upi', 'card', 'netbanking', 'wallet'] as const) expect(captureMethodReview(m, m)).toBeNull();
  });

  it('C1: a capture by another method, or by a method outside the four (emi, paylater), is method_mismatch', () => {
    expect(captureMethodReview('card', 'upi')).toBe('method_mismatch');
    expect(captureMethodReview('upi', 'emi')).toBe('method_mismatch');
    expect(captureMethodReview('netbanking', 'paylater')).toBe('method_mismatch');
  });

  it('C1: an order without a fee method (absorbed, or the flag off) or a capture naming no method needs no review', () => {
    expect(captureMethodReview(null, 'card')).toBeNull();
    expect(captureMethodReview('card', null)).toBeNull();
  });
});
