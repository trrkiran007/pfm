import { defineStateMachine } from '@propsquare/shared-kernel';
import { MvpChannels, type ChannelKind } from './channels';
import type { CatalogueEntry } from './notice-catalogue';

/**
 * I7 slice 3 (COM-01, BR-COM-02, BR-COM-04, OQ-335, ADR-0018): delivery rules. Pure and deterministic: the clock and the jitter
 * are passed in by the caller.
 */

/** CLAUDE.md section 12 with the OQ-335 additions: `queued -> failed | cancelled`. */
export const MessageStatuses = ['queued', 'sent', 'delivered', 'read', 'failed', 'cancelled'] as const;
export type MessageStatus = (typeof MessageStatuses)[number];

export const isMessageStatus = (value: unknown): value is MessageStatus =>
  typeof value === 'string' && (MessageStatuses as readonly string[]).includes(value);

export const messageMachine = defineStateMachine<MessageStatus>('message', {
  queued: ['sent', 'failed', 'cancelled'],
  sent: ['delivered', 'failed'],
  delivered: ['read'],
  read: [],
  failed: [],
  cancelled: [],
});

const RANK: Readonly<Partial<Record<MessageStatus, number>>> = { queued: 0, sent: 1, delivered: 2, read: 3 };

/** ADR-0018: status moves forward by rank (`queued < sent < delivered < read`); `failed` and `cancelled` have no rank. */
export const messageStatusRank = (status: MessageStatus): number | null => RANK[status] ?? null;

// ---------------------------------------------------------------- BR-COM-04 retries ----------------------------------------

/** BR-COM-04: the first attempt plus 3 retries. */
export const MAX_SEND_ATTEMPTS = 4;
/** BR-COM-04: the span of the first retry (doubled per attempt); the jitter spreads each delay over the upper half of its span. */
export const RETRY_BASE_DELAY_MS = 60_000;

const clamp01 = (n: number): number => (Number.isFinite(n) ? Math.min(Math.max(n, 0), 0.999999) : 0);

/** BR-COM-04: the delay after failed attempt `attempt` (1-based): half the span plus up to another half of jitter. */
export function retryDelayMs(attempt: number, jitter: number): number {
  const span = RETRY_BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1);
  return Math.floor(span / 2 + (span / 2) * clamp01(jitter));
}

/** The provider's answer class (ChannelSendResult). `not_configured`: no adapter is bound; fails closed and is not retried. */
export type SendFailureClass = 'transient' | 'permanent' | 'not_configured';

export type AfterFailure =
  | { readonly kind: 'retry'; readonly notBefore: Date; readonly code: string }
  | { readonly kind: 'fail'; readonly code: string; readonly exhausted: boolean };

/**
 * BR-COM-04 (OQ-335): what follows a failed attempt. A transient failure is retried after the backoff while attempts remain; the
 * fourth transient failure fails the message (`exhausted`). A permanent failure, or a channel with no adapter, fails at once.
 */
export function afterFailedAttempt(input: {
  readonly attempts: number;
  readonly failure: SendFailureClass;
  readonly code: string;
  readonly now: Date;
  readonly jitter: number;
}): AfterFailure {
  if (input.failure !== 'transient') return { kind: 'fail', code: input.code, exhausted: false };
  if (input.attempts >= MAX_SEND_ATTEMPTS) return { kind: 'fail', code: input.code, exhausted: true };
  return {
    kind: 'retry',
    notBefore: new Date(input.now.getTime() + retryDelayMs(input.attempts, input.jitter)),
    code: input.code,
  };
}

// ---------------------------------------------------------------- ADR-0018 lease ----------------------------------------

/** ADR-0018: the provider timeout the adapters use and the margin of the lease. */
export const PROVIDER_TIMEOUT_MS = 30_000;
export const LEASE_MARGIN_MS = 30_000;
export const DISPATCH_LEASE_MS = PROVIDER_TIMEOUT_MS + LEASE_MARGIN_MS;

export const leaseUntil = (now: Date, providerTimeoutMs = PROVIDER_TIMEOUT_MS, marginMs = LEASE_MARGIN_MS): Date =>
  new Date(now.getTime() + providerTimeoutMs + marginMs);

/**
 * R25 M2 (ADR-0018): the latest instant a send may still wait for the provider limiter: the lease minus the provider timeout, so
 * a call started by then ends (or times out) before the lease expires and no second dispatcher can overlap it. Past it, the attempt
 * answers `transient('limiter_timeout')` without calling the provider.
 */
export const sendDeadline = (now: Date, providerTimeoutMs = PROVIDER_TIMEOUT_MS, marginMs = LEASE_MARGIN_MS): Date =>
  new Date(leaseUntil(now, providerTimeoutMs, marginMs).getTime() - providerTimeoutMs);

/** ADR-0018: a queued message whose hold (`not_before`) has passed and whose lease (`claimed_until`) has expired. */
export function isClaimable(
  row: { readonly status: MessageStatus; readonly notBefore: Date | null; readonly claimedUntil: Date | null },
  now: Date,
): boolean {
  if (row.status !== 'queued') return false;
  if (row.notBefore && row.notBefore.getTime() > now.getTime()) return false;
  if (row.claimedUntil && row.claimedUntil.getTime() >= now.getTime()) return false;
  return true;
}

// ---------------------------------------------------------------- ADR-0018 intake ----------------------------------------

/**
 * ADR-0018: why intake recorded no message for a request or a channel (besides the BR-COM-01 policy reasons). Each is a handled
 * outcome stored on the notification, never a dead letter (architect m10, m11).
 */
export const IntakeSkipReasons = [
  'unknown_template',
  'secret_template',
  'unsupported_channel',
  'unsupported_recipient',
  'unknown_permission',
  'no_recipients',
  'property_archived',
  // I7 slice 6 fix (BR-COM-03, OQ-406, owner ruling R41): a dues reminder of an invoice settled before intake. Appended.
  'invoice_settled',
] as const;
export type IntakeSkipReason = (typeof IntakeSkipReasons)[number];

/** Why a queued message was cancelled at send time (OQ-335). */
export const MessageCancelReasons = [
  'opted_out',
  'property_archived',
  'invoice_settled',
  // I7 slice 6 fix (COM-03, OQ-407, owner ruling R43): the dues reminder rule disabled, or the offset dropped. Appended.
  'rule_disabled',
] as const;
export type MessageCancelReason = (typeof MessageCancelReasons)[number];

export interface CandidateChannels {
  readonly channels: readonly ChannelKind[];
  /** `*` stands for every channel (a request with no usable key). */
  readonly skipped: readonly { readonly channel: string; readonly reason: IntakeSkipReason }[];
}

/**
 * ADR-0018 (architect M4, m10): the channels intake decides for one request. A null channel means every channel the key is
 * written for; a non-null channel restricts the request to it. SMS, push or an unknown channel is `unsupported_channel`; an
 * unknown key `unknown_template`; a secret key (OTP, invitation link, OQ-331) never travels as a notice (`secret_template`).
 */
export function candidateChannels(entry: CatalogueEntry | undefined, requested: string | null): CandidateChannels {
  if (!entry) return { channels: [], skipped: [{ channel: '*', reason: 'unknown_template' }] };
  if (entry.secret) return { channels: [], skipped: [{ channel: '*', reason: 'secret_template' }] };
  if (requested === null) return { channels: [...entry.channels], skipped: [] };
  const supported =
    (MvpChannels as readonly string[]).includes(requested) && (entry.channels as readonly string[]).includes(requested);
  return supported
    ? { channels: [requested as ChannelKind], skipped: [] }
    : { channels: [], skipped: [{ channel: requested, reason: 'unsupported_channel' }] };
}
