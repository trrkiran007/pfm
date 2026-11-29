import { describe, expect, it } from 'vitest';
import {
  CHEQUE_PAYMENT_STATES,
  chequePaymentMachine as chequeMachine,
  OFFLINE_PAYMENT_STATES,
  offlinePaymentMachine as offlineMachine,
  ONLINE_PAYMENT_STATES,
  onlinePaymentMachine as onlineMachine,
  type ChequePaymentState,
  type OfflinePaymentState,
  type OnlinePaymentState,
} from './payment-machine';
import { RECEIPT_STATES, receiptMachine, type ReceiptState } from './receipt-machine';

/**
 * ADR-0011 with Addenda A and B (BR-PAY-05 to 07, BR-PAY-08, PAY-05, PAY-07, OQ-05 to OQ-07). Only the listed transitions are
 * legal; any other transition is INVALID_STATE. One test per legal and per illegal transition, for each machine.
 */
type Pair<S> = [S, S];
const pairsOf = <S extends string>(states: readonly S[]): Pair<S>[] =>
  states.flatMap((from) => states.map((to) => [from, to] as Pair<S>));
const partition = <S extends string>(states: readonly S[], legal: Pair<S>[]) => {
  const isLegal = (p: Pair<S>) => legal.some(([f, t]) => f === p[0] && t === p[1]);
  return { legal, illegal: pairsOf(states).filter((p) => !isLegal(p)) };
};

const ONLINE_LEGAL: Pair<OnlinePaymentState>[] = [
  ['initiated', 'success'],
  ['initiated', 'failed'],
  ['success', 'reversed'],
];
const OFFLINE_LEGAL: Pair<OfflinePaymentState>[] = [
  ['pending_confirmation', 'success'],
  ['pending_confirmation', 'rejected'],
  ['success', 'reversed'],
];
const CHEQUE_LEGAL: Pair<ChequePaymentState>[] = [
  ['pending_confirmation', 'received'],
  ['pending_confirmation', 'rejected'],
  ['received', 'deposited'],
  ['deposited', 'cleared'],
  ['deposited', 'bounced'],
  ['cleared', 'reversed'],
];
const RECEIPT_LEGAL: Pair<ReceiptState>[] = [
  ['provisional', 'issued'],
  ['provisional', 'cancelled'],
  ['issued', 'cancelled'],
];

describe('ADR-0011 online payment machine', () => {
  const { legal, illegal } = partition(ONLINE_PAYMENT_STATES, ONLINE_LEGAL);
  it.each(legal)('PAY-03 / BR-PAY-01: online %s -> %s is legal', (from, to) => {
    expect(onlineMachine.transition(from, to)).toEqual({ ok: true, value: to });
  });
  it.each(illegal)('ADR-0011: online %s -> %s is INVALID_STATE', (from, to) => {
    const r = onlineMachine.transition(from, to);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
  });
});

describe('ADR-0011 offline (non-cheque) payment machine', () => {
  const { legal, illegal } = partition(OFFLINE_PAYMENT_STATES, OFFLINE_LEGAL);
  it.each(legal)('BR-PAY-07 / OQ-07: offline %s -> %s is legal', (from, to) => {
    expect(offlineMachine.transition(from, to)).toEqual({ ok: true, value: to });
  });
  it.each(illegal)('ADR-0011: offline %s -> %s is INVALID_STATE', (from, to) => {
    const r = offlineMachine.transition(from, to);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
  });
  it('OQ-07: a rejected payment is terminal and a rejected payment has no outgoing transition', () => {
    expect(offlineMachine.isTerminal('rejected')).toBe(true);
    expect(offlineMachine.allowedFrom('rejected')).toEqual([]);
  });
});

describe('ADR-0011 cheque payment machine', () => {
  const { legal, illegal } = partition(CHEQUE_PAYMENT_STATES, CHEQUE_LEGAL);
  it.each(legal)('PAY-05 / BR-PAY-05: cheque %s -> %s is legal', (from, to) => {
    expect(chequeMachine.transition(from, to)).toEqual({ ok: true, value: to });
  });
  it.each(illegal)('PAY-05: cheque %s -> %s is INVALID_STATE', (from, to) => {
    const r = chequeMachine.transition(from, to);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
  });
  it('PAY-05: a bounced cheque cannot clear later, and a received cheque cannot bounce before it is deposited', () => {
    expect(chequeMachine.canTransition('bounced', 'cleared')).toBe(false);
    expect(chequeMachine.canTransition('received', 'bounced')).toBe(false);
  });
});

describe('ADR-0011 provisional receipt machine (OQ-06)', () => {
  const { legal, illegal } = partition(RECEIPT_STATES, RECEIPT_LEGAL);
  it.each(legal)('RCT-06 / BR-PAY-08: receipt %s -> %s is legal', (from, to) => {
    expect(receiptMachine.transition(from, to)).toEqual({ ok: true, value: to });
  });
  it.each(illegal)('ADR-0011: receipt %s -> %s is INVALID_STATE', (from, to) => {
    const r = receiptMachine.transition(from, to);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
  });
  it('BR-PAY-08: a cancelled receipt keeps its place as a terminal state (the number is never reused)', () => {
    expect(receiptMachine.isTerminal('cancelled')).toBe(true);
  });
});
