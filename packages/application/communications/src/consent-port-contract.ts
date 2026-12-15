import type { RecipientKind } from '@propsquare/domain-communications';

/**
 * I7 slice 9 fix pass (owner ruling R64 M2.3; finding F1; COM-06, BR-COM-01, OQ-330): the contract of
 * `ChannelConsentRepository.consented`, as data, so the application's in-memory fake (settings.test.ts) and the store adapter
 * (PgChannelConsentRepository, infrastructure test consent-port-contract.int.test.ts) run the same cases. Each case records
 * actions in order (later `at` is later) for named recipients and asks `consented` about some of them; the answer is the set of
 * the asked recipients' ids (never `kind:id` keys) whose latest action is a grant. Names stand for fresh ids per run.
 */
export interface ConsentPortCase {
  readonly name: string;
  readonly recipients: Readonly<Record<string, RecipientKind>>;
  readonly actions: ReadonlyArray<readonly [recipient: string, action: 'granted' | 'revoked']>;
  readonly ask: readonly string[];
  readonly consented: readonly string[];
}

export const CONSENT_PORT_CASES: readonly ConsentPortCase[] = [
  {
    name: 'a member who granted is consented, by its member id',
    recipients: { m: 'member' },
    actions: [['m', 'granted']],
    ask: ['m'],
    consented: ['m'],
  },
  {
    name: 'a user who granted is consented, by its user id',
    recipients: { u: 'user' },
    actions: [['u', 'granted']],
    ask: ['u'],
    consented: ['u'],
  },
  {
    name: 'the latest action wins for every kind: grant then revoke is not consented, revoke then grant is',
    recipients: { m1: 'member', m2: 'member', u1: 'user', u2: 'user' },
    actions: [
      ['m1', 'granted'],
      ['m1', 'revoked'],
      ['m2', 'revoked'],
      ['m2', 'granted'],
      ['u1', 'granted'],
      ['u1', 'revoked'],
      ['u2', 'revoked'],
      ['u2', 'granted'],
    ],
    ask: ['m1', 'm2', 'u1', 'u2'],
    consented: ['m2', 'u2'],
  },
  {
    name: 'a recipient never asked about, or who never acted, is not in the answer',
    recipients: { m: 'member', u: 'user', quiet: 'member' },
    actions: [
      ['m', 'granted'],
      ['u', 'granted'],
    ],
    ask: ['m', 'quiet'],
    consented: ['m'],
  },
  {
    name: 'no recipients asked is an empty answer',
    recipients: { m: 'member' },
    actions: [['m', 'granted']],
    ask: [],
    consented: [],
  },
];
