import { describe, expect, it } from 'vitest';
import type { StateMachine } from '@propsquare/shared-kernel';
import { chequePaymentMachine, offlinePaymentMachine, onlinePaymentMachine } from './payment-machine';
import { receiptMachine } from './receipt-machine';

/**
 * QA probe, I5 slice 1 (ADR-0011 with Addenda A and B, OQ-06, OQ-07, OQ-112, CLAUDE.md section 12): every ordered pair of
 * states of every payment and receipt machine, against a table written here from the ruling text, not from the code.
 *
 * - Online (ADR-0011 "Resulting machines"): initiated → success | failed; success → reversed.
 * - Offline non-cheque (ADR-0011; Addendum A OQ-07(a); PAY-07 reversal, CLAUDE.md section 12 "Payment reversal: success →
 *   reversed"): pending_confirmation → success | rejected; success → reversed.
 * - Cheque (ADR-0011 ruling 3; Addendum A OQ-07(a) and (c); OQ-112): pending_confirmation → received | rejected; received →
 *   deposited; deposited → cleared | bounced; cleared → reversed. A cheque is never bounced or cleared before it is deposited.
 * - Receipt (Addendum A OQ-06): provisional → issued | cancelled; issued → cancelled.
 * Self-transitions are illegal everywhere; every illegal pair is INVALID_STATE.
 */
interface Expected {
  readonly name: string;
  readonly machine: StateMachine<string>;
  readonly states: readonly string[];
  readonly legal: Readonly<Record<string, readonly string[]>>;
}

const MACHINES: readonly Expected[] = [
  {
    name: 'payment.online',
    machine: onlinePaymentMachine as unknown as StateMachine<string>,
    states: ['initiated', 'success', 'failed', 'reversed'],
    legal: { initiated: ['success', 'failed'], success: ['reversed'] },
  },
  {
    name: 'payment.offline',
    machine: offlinePaymentMachine as unknown as StateMachine<string>,
    states: ['pending_confirmation', 'success', 'rejected', 'reversed'],
    legal: { pending_confirmation: ['success', 'rejected'], success: ['reversed'] },
  },
  {
    name: 'payment.cheque',
    machine: chequePaymentMachine as unknown as StateMachine<string>,
    states: ['pending_confirmation', 'received', 'deposited', 'cleared', 'bounced', 'rejected', 'reversed'],
    legal: {
      pending_confirmation: ['received', 'rejected'],
      received: ['deposited'],
      deposited: ['cleared', 'bounced'],
      cleared: ['reversed'],
    },
  },
  {
    name: 'receipt',
    machine: receiptMachine as unknown as StateMachine<string>,
    states: ['provisional', 'issued', 'cancelled'],
    legal: { provisional: ['issued', 'cancelled'], issued: ['cancelled'] },
  },
];

/** Every state any of the four machines knows, so cross-machine pairs (a cheque state on the online machine) are probed. */
const UNIVERSE = [...new Set(MACHINES.flatMap((m) => m.states))].sort();

const isLegal = (m: Expected, from: string, to: string): boolean => (m.legal[from] ?? []).includes(to);

describe('ADR-0011 / OQ-06 / OQ-07 / OQ-112 QA probe: machine state sets', () => {
  for (const m of MACHINES) {
    it(`ADR-0011: ${m.name} has exactly the ruled states`, () => {
      expect([...m.machine.states].sort()).toEqual([...m.states].sort());
    });

    it(`ADR-0011: ${m.name} terminal states are exactly those with no ruled exit`, () => {
      const terminal = m.states.filter((s) => (m.legal[s] ?? []).length === 0).sort();
      expect(m.states.filter((s) => m.machine.isTerminal(s)).sort()).toEqual(terminal);
    });

    it(`ADR-0011: ${m.name} allowedFrom lists exactly the ruled exits`, () => {
      for (const s of m.states) expect([...m.machine.allowedFrom(s)].sort(), s).toEqual([...(m.legal[s] ?? [])].sort());
    });
  }
});

describe('ADR-0011 / OQ-06 / OQ-07 / OQ-112 QA probe: every ordered pair', () => {
  for (const m of MACHINES) {
    const pairs = m.states.flatMap((from) => m.states.map((to) => [from, to] as const));
    it.each(pairs)(`ADR-0011: ${m.name} %s → %s matches the ruling`, (from, to) => {
      const legal = isLegal(m, from, to);
      expect(m.machine.canTransition(from, to)).toBe(legal);
      const r = m.machine.transition(from, to);
      if (legal) {
        expect(r).toEqual({ ok: true, value: to });
      } else {
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
      }
    });
  }

  it('ADR-0011: the number of legal transitions is exactly the ruled count (online 3, offline 3, cheque 6, receipt 3)', () => {
    const count = (m: Expected) =>
      m.states.flatMap((f) => m.states.filter((t) => m.machine.canTransition(f, t))).length;
    expect(MACHINES.map((m) => [m.name, count(m)])).toEqual([
      ['payment.online', 3],
      ['payment.offline', 3],
      ['payment.cheque', 6],
      ['receipt', 3],
    ]);
  });
});

describe('ADR-0011 QA probe: states foreign to a machine never transition', () => {
  for (const m of MACHINES) {
    const foreign = UNIVERSE.filter((s) => !m.states.includes(s));
    it(`ADR-0011: ${m.name} refuses every pair naming a state it does not have`, () => {
      for (const f of foreign)
        for (const t of UNIVERSE) {
          expect(m.machine.canTransition(f, t), `${f} → ${t}`).toBe(false);
          expect(m.machine.canTransition(t, f), `${t} → ${f}`).toBe(false);
          expect(m.machine.transition(f, t).ok, `${f} → ${t}`).toBe(false);
        }
    });
  }

  it('BR-PAY-05: a cheque is never cleared or bounced straight from received (it must be deposited first)', () => {
    expect(chequePaymentMachine.canTransition('received', 'cleared')).toBe(false);
    expect(chequePaymentMachine.canTransition('received', 'bounced')).toBe(false);
  });

  it('OQ-07(c): a bounced cheque is never reversed and a reversed payment never comes back', () => {
    expect(chequePaymentMachine.canTransition('bounced', 'reversed')).toBe(false);
    for (const s of chequePaymentMachine.states) expect(chequePaymentMachine.canTransition('reversed', s)).toBe(false);
    for (const s of offlinePaymentMachine.states)
      expect(offlinePaymentMachine.canTransition('reversed', s)).toBe(false);
    for (const s of onlinePaymentMachine.states) expect(onlinePaymentMachine.canTransition('reversed', s)).toBe(false);
  });
});

describe('ADR-0011 QA probe (hardening): a corrupt state string is refused, never thrown on', () => {
  // A state read from a row or a body is a string; Object.prototype keys must not be mistaken for table entries.
  const PROTO_KEYS = ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'valueOf'];
  for (const m of MACHINES) {
    it(`ADR-0011: ${m.name} answers false / INVALID_STATE for Object.prototype keys`, () => {
      for (const k of PROTO_KEYS) {
        expect(() => m.machine.canTransition(k, m.states[0]!), k).not.toThrow();
        expect(m.machine.canTransition(k, m.states[0]!), k).toBe(false);
        expect(() => m.machine.transition(k, m.states[0]!), k).not.toThrow();
        expect(m.machine.transition(k, m.states[0]!).ok, k).toBe(false);
      }
    });
  }
});
