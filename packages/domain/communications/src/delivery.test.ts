import { describe, expect, it } from 'vitest';
import {
  DISPATCH_LEASE_MS,
  MAX_SEND_ATTEMPTS,
  MessageStatuses,
  RETRY_BASE_DELAY_MS,
  afterFailedAttempt,
  candidateChannels,
  catalogueEntry,
  isClaimable,
  leaseUntil,
  messageMachine,
  messageStatusRank,
  retryDelayMs,
  type MessageStatus,
} from './index';

/**
 * I7 slice 3 (COM-01, BR-COM-02, BR-COM-04, OQ-335, ADR-0018): the message machine, the retry policy, the dispatch lease and the
 * intake's candidate channels. Pure and deterministic: time and jitter are passed in.
 */
const LEGAL: ReadonlyArray<readonly [MessageStatus, MessageStatus]> = [
  ['queued', 'sent'],
  ['queued', 'failed'],
  ['queued', 'cancelled'],
  ['sent', 'delivered'],
  ['sent', 'failed'],
  ['delivered', 'read'],
];

describe('CLAUDE.md section 12 / OQ-335 message machine', () => {
  for (const [from, to] of LEGAL)
    it(`OQ-335: ${from} -> ${to} is legal`, () => {
      expect(messageMachine.transition(from, to)).toEqual({ ok: true, value: to });
    });

  const illegal = MessageStatuses.flatMap((from) =>
    MessageStatuses.filter((to) => !LEGAL.some(([f, t]) => f === from && t === to)).map((to) => [from, to] as const),
  );
  for (const [from, to] of illegal)
    it(`OQ-335: ${from} -> ${to} is INVALID_STATE`, () => {
      const r = messageMachine.transition(from, to);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
    });

  it('OQ-335: failed, cancelled and read are terminal', () => {
    for (const s of ['failed', 'cancelled', 'read'] as const) expect(messageMachine.isTerminal(s), s).toBe(true);
    for (const s of ['queued', 'sent', 'delivered'] as const) expect(messageMachine.isTerminal(s), s).toBe(false);
  });

  it('ADR-0018: the status rank orders queued < sent < delivered < read; failed and cancelled have none', () => {
    expect(messageStatusRank('queued')).toBe(0);
    expect(messageStatusRank('sent')).toBe(1);
    expect(messageStatusRank('delivered')).toBe(2);
    expect(messageStatusRank('read')).toBe(3);
    expect(messageStatusRank('failed')).toBeNull();
    expect(messageStatusRank('cancelled')).toBeNull();
  });
});

describe('BR-COM-04 retries: 3 retries with exponential backoff and jitter, then failed', () => {
  const now = new Date('2026-12-11T10:00:00.000Z');

  it('BR-COM-04: four attempts in all (the first plus 3 retries)', () => {
    expect(MAX_SEND_ATTEMPTS).toBe(4);
  });

  it('BR-COM-04: the delay doubles per attempt and the jitter spreads it over the upper half of the span', () => {
    expect(retryDelayMs(1, 0)).toBe(RETRY_BASE_DELAY_MS / 2);
    expect(retryDelayMs(1, 0.999999)).toBeLessThan(RETRY_BASE_DELAY_MS);
    expect(retryDelayMs(2, 0)).toBe(RETRY_BASE_DELAY_MS);
    expect(retryDelayMs(3, 0)).toBe(RETRY_BASE_DELAY_MS * 2);
    expect(retryDelayMs(3, 0.5)).toBe(RETRY_BASE_DELAY_MS * 3);
  });

  it('BR-COM-04: a jitter outside [0, 1) is clamped (never a negative or a doubled delay)', () => {
    expect(retryDelayMs(1, -5)).toBe(RETRY_BASE_DELAY_MS / 2);
    expect(retryDelayMs(1, 7)).toBeLessThan(RETRY_BASE_DELAY_MS);
    expect(retryDelayMs(1, Number.NaN)).toBe(RETRY_BASE_DELAY_MS / 2);
  });

  it('BR-COM-04: a transient failure on attempts 1 to 3 is retried after the backoff', () => {
    for (const attempts of [1, 2, 3]) {
      const d = afterFailedAttempt({ attempts, failure: 'transient', code: 'timeout', now, jitter: 0 });
      expect(d).toEqual({
        kind: 'retry',
        notBefore: new Date(now.getTime() + retryDelayMs(attempts, 0)),
        code: 'timeout',
      });
    }
  });

  it('BR-COM-04: a transient failure on the 4th attempt fails the message (3 retries done)', () => {
    expect(afterFailedAttempt({ attempts: 4, failure: 'transient', code: 'http_503', now, jitter: 0.3 })).toEqual({
      kind: 'fail',
      code: 'http_503',
      exhausted: true,
    });
  });

  it('BR-COM-04: a permanent failure fails at once with its reason code, whatever the attempt', () => {
    expect(afterFailedAttempt({ attempts: 1, failure: 'permanent', code: 'invalid_address', now, jitter: 0 })).toEqual({
      kind: 'fail',
      code: 'invalid_address',
      exhausted: false,
    });
  });

  it('ADR-0018: a channel with no adapter bound fails at once (fail closed, never retried)', () => {
    expect(
      afterFailedAttempt({ attempts: 1, failure: 'not_configured', code: 'channel_not_configured', now, jitter: 0 }),
    ).toEqual({ kind: 'fail', code: 'channel_not_configured', exhausted: false });
  });
});

describe('ADR-0018 dispatch lease', () => {
  const now = new Date('2026-12-11T10:00:00.000Z');

  it('ADR-0018: the lease is the provider timeout plus a margin from the claim', () => {
    expect(leaseUntil(now).getTime() - now.getTime()).toBe(DISPATCH_LEASE_MS);
    expect(leaseUntil(now, 5_000, 1_000).getTime() - now.getTime()).toBe(6_000);
  });

  it('ADR-0018: only a queued message whose hold and lease have passed is claimable', () => {
    const past = new Date(now.getTime() - 1);
    const future = new Date(now.getTime() + 1);
    expect(isClaimable({ status: 'queued', notBefore: null, claimedUntil: null }, now)).toBe(true);
    expect(isClaimable({ status: 'queued', notBefore: past, claimedUntil: past }, now)).toBe(true);
    expect(isClaimable({ status: 'queued', notBefore: now, claimedUntil: null }, now)).toBe(true);
    expect(isClaimable({ status: 'queued', notBefore: future, claimedUntil: null }, now)).toBe(false);
    expect(isClaimable({ status: 'queued', notBefore: null, claimedUntil: future }, now)).toBe(false);
    expect(isClaimable({ status: 'queued', notBefore: null, claimedUntil: now }, now)).toBe(false);
    for (const s of ['sent', 'failed', 'cancelled', 'delivered', 'read'] as const)
      expect(isClaimable({ status: s, notBefore: null, claimedUntil: null }, now), s).toBe(false);
  });
});

describe('ADR-0018 intake candidate channels (a non-null channel restricts; null is every channel of the key)', () => {
  const invoice = catalogueEntry('receivables.invoice.issued');

  it('ADR-0018: null means every channel the key is written for', () => {
    expect(candidateChannels(invoice, null)).toEqual({ channels: ['in_app', 'email', 'whatsapp'], skipped: [] });
  });

  it('ADR-0018 (architect M4): a non-null channel restricts the request to it', () => {
    expect(candidateChannels(invoice, 'email')).toEqual({ channels: ['email'], skipped: [] });
    expect(candidateChannels(invoice, 'in_app')).toEqual({ channels: ['in_app'], skipped: [] });
  });

  it('ADR-0018 (architect m10): sms, push or an unknown channel is recorded unsupported_channel, never a dead letter', () => {
    for (const c of ['sms', 'push', 'pigeon'])
      expect(candidateChannels(invoice, c), c).toEqual({
        channels: [],
        skipped: [{ channel: c, reason: 'unsupported_channel' }],
      });
  });

  it('ADR-0018: a key unknown to the catalogue, or a secret key, sends on no channel', () => {
    expect(candidateChannels(undefined, null)).toEqual({
      channels: [],
      skipped: [{ channel: '*', reason: 'unknown_template' }],
    });
    expect(candidateChannels(catalogueEntry('identity.otp'), null)).toEqual({
      channels: [],
      skipped: [{ channel: '*', reason: 'secret_template' }],
    });
  });
});

describe('R25 M2 the provider wait deadline (ADR-0018 lease)', () => {
  it('R25 M2 / BR-COM-02: a send may wait for the provider limiter only until the lease minus the provider timeout', async () => {
    const { sendDeadline, PROVIDER_TIMEOUT_MS } = await import('./index');
    const now = new Date('2026-12-12T05:00:00.000Z');
    expect(sendDeadline(now).getTime()).toBe(leaseUntil(now).getTime() - PROVIDER_TIMEOUT_MS);
    // A provider call started at the deadline still ends (timeout) before the lease expires, so no second dispatcher overlaps.
    expect(sendDeadline(now).getTime() + PROVIDER_TIMEOUT_MS).toBeLessThanOrEqual(leaseUntil(now).getTime());
    expect(sendDeadline(now).getTime()).toBeGreaterThan(now.getTime());
  });
});
