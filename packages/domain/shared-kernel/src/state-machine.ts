import { domainError, ErrorCodes, type DomainError } from './domain-error';
import { err, ok, type Result } from './result';

/**
 * Declarative state machine (BRD section 8): only listed transitions are legal; anything else is
 * INVALID_STATE (API maps to 409). Each entity defines its table once, in its context domain.
 */
export type TransitionTable<S extends string> = { readonly [K in S]: readonly S[] };

export interface StateMachine<S extends string> {
  readonly name: string;
  readonly states: readonly S[];
  canTransition(from: S, to: S): boolean;
  transition(from: S, to: S): Result<S, DomainError>;
  isTerminal(state: S): boolean;
  allowedFrom(state: S): readonly S[];
}

export function defineStateMachine<S extends string>(name: string, table: TransitionTable<S>): StateMachine<S> {
  const states = Object.keys(table) as S[];
  for (const from of states) {
    for (const to of table[from]) {
      if (!(to in table)) throw new Error(`${name}: transition ${from} → ${to} targets an unknown state`);
    }
  }
  const frozen = Object.freeze({ ...table });
  // Own entries only: a state string such as `constructor` or `toString` must not reach Object.prototype (I5 slice 1 QA).
  const next = (from: S): readonly S[] => (Object.hasOwn(frozen, from) ? frozen[from] : []);
  return Object.freeze({
    name,
    states,
    canTransition: (from: S, to: S) => next(from).includes(to),
    transition(from: S, to: S): Result<S, DomainError> {
      if (next(from).includes(to)) return ok(to);
      return err(
        domainError(ErrorCodes.INVALID_STATE, `${name} cannot move from ${from} to ${to}`, [
          { entity: name, from, to },
        ]),
      );
    },
    isTerminal: (state: S) => next(state).length === 0,
    allowedFrom: (state: S) => next(state),
  });
}
