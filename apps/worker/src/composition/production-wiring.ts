import type { InvitationSender } from '@propsquare/application-identity';

/**
 * Tester observation (I7 slice 5 fix pass): the worker's production switches, in one place main.ts spreads into its composition
 * (and a unit test pins): the paid booking saga's consumers (I6 slice 4) and the completed notice catalogue (I7 slice 5).
 */
export const PRODUCTION_WORKER_FLAGS = { paidBookingSaga: true, catalogueNotices: true } as const;

/**
 * OQ-331: the member invitation sender is bound once the composition exists (the SecretMessageCommand sender needs it); the
 * consumer is registered before. A send before binding is a wiring bug and throws (the job retries).
 */
export function lateBoundInvitationSender(): {
  readonly sender: InvitationSender;
  bind(sender: InvitationSender): void;
} {
  let bound: InvitationSender | null = null;
  return {
    sender: {
      send: (input) => {
        if (!bound) throw new Error('the invitation sender is not bound yet');
        return bound.send(input);
      },
    },
    bind: (sender) => {
      bound = sender;
    },
  };
}
