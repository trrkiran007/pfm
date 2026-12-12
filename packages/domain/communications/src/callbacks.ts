import type { ChannelKind } from './channels';
import { messageMachine, messageStatusRank, type MessageStatus } from './delivery';

/**
 * I7 slice 4 (COM-07, COM-15, ADR-0018 "Webhooks", OQ-333): provider status callbacks. Pure and deterministic: the provider's
 * payload is parsed and its signature verified in infrastructure; this module names what a callback reports and decides what it
 * does to a message. Time is passed in.
 */

/** The providers that report delivery status (SMTP reports `sent` only, through dispatch; it has no callback). */
export const CallbackProviders = ['touchbaze', 'ses'] as const;
export type CallbackProvider = (typeof CallbackProviders)[number];

export const isCallbackProvider = (value: unknown): value is CallbackProvider =>
  typeof value === 'string' && (CallbackProviders as readonly string[]).includes(value);

/** The channel whose messages a provider reports on (one platform-level provider per channel, OQ-333). */
export const callbackChannelOf = (provider: CallbackProvider): Extract<ChannelKind, 'email' | 'whatsapp'> =>
  provider === 'ses' ? 'email' : 'whatsapp';

/** The provider whose callbacks a message of this channel receives; null for a channel with none. */
export function callbackProviderOfChannel(channel: string): CallbackProvider | null {
  if (channel === 'email') return 'ses';
  if (channel === 'whatsapp') return 'touchbaze';
  return null;
}

/**
 * What a callback reports. `complaint` (a recipient marked an email as spam) and `other` (a transient bounce, a delay, an event
 * without a status meaning) are recorded with their code and move no status.
 */
export const CallbackStatuses = ['sent', 'delivered', 'read', 'failed', 'complaint', 'other'] as const;
export type CallbackStatus = (typeof CallbackStatuses)[number];

/** One callback as its adapter normalised it: ids, a status, a code and an instant; never an address, number or text. */
export interface NormalizedCallback {
  readonly provider: CallbackProvider;
  /** The provider's own id of this event (the SNS MessageId; Touchbaze's event id when it sends one). */
  readonly providerEventId: string | null;
  /** Our message id, when the provider echoes the client reference we sent (a UUID). */
  readonly clientReference: string | null;
  /** The provider's id of the message (recorded by transaction 2 of dispatch). */
  readonly providerMessageId: string | null;
  readonly status: CallbackStatus;
  /** A short provider code (lower case), never free text. */
  readonly errorCode: string | null;
  readonly providerAt: Date | null;
}

/** OQ-367 (provisional, ADR-0018 addendum B): Touchbaze Engage status words. Anything unknown is `other`. */
export function touchbazeStatusOf(raw: string): CallbackStatus {
  switch (raw.toLowerCase()) {
    case 'sent':
    case 'accepted':
    case 'submitted':
      return 'sent';
    case 'delivered':
      return 'delivered';
    case 'read':
    case 'seen':
      return 'read';
    case 'failed':
    case 'undelivered':
    case 'rejected':
    case 'expired':
      return 'failed';
    default:
      return 'other';
  }
}

/**
 * COM-07: an SES event (configuration-set event publishing, or the classic notification type, through SNS). A permanent bounce,
 * a rejection and a rendering failure fail the message with their code; a transient bounce and a delay are recorded only; a
 * complaint is recorded with its code and moves no status (OQ proposal of slice 4); an open or a click is a read (the BRD's
 * "read, where the channel reports it").
 */
export function sesStatusOf(
  eventType: string,
  bounceType: string | null,
): { readonly status: CallbackStatus; readonly errorCode: string | null } {
  switch (eventType) {
    case 'Send':
      return { status: 'sent', errorCode: null };
    case 'Delivery':
      return { status: 'delivered', errorCode: null };
    case 'Open':
    case 'Click':
      return { status: 'read', errorCode: null };
    case 'Bounce':
      if (bounceType === 'Permanent') return { status: 'failed', errorCode: 'ses_bounce_permanent' };
      if (bounceType === 'Transient') return { status: 'other', errorCode: 'ses_bounce_transient' };
      return { status: 'other', errorCode: 'ses_bounce_undetermined' };
    case 'Complaint':
      return { status: 'complaint', errorCode: 'ses_complaint' };
    case 'Reject':
      return { status: 'failed', errorCode: 'ses_reject' };
    case 'Rendering Failure':
      return { status: 'failed', errorCode: 'ses_rendering_failure' };
    case 'DeliveryDelay':
      return { status: 'other', errorCode: 'ses_delivery_delay' };
    default:
      return { status: 'other', errorCode: null };
  }
}

const SAFE_EVENT_ID = /^[A-Za-z0-9:._-]{1,200}$/;

/**
 * BR-COM-02 (ADR-0018): the idempotency key of a callback within its provider: the provider's event id when it names a usable
 * one, otherwise the SHA-256 of the exact body; R28 M3: an item of a batch is keyed by the body hash and its index, so every
 * item of a batch without ids is kept (a repeated delivery of the same body is still stored once).
 */
export function callbackEventKey(
  _provider: CallbackProvider,
  providerEventId: string | null,
  bodyHash: string,
  index?: number,
): string {
  if (providerEventId && SAFE_EVENT_ID.test(providerEventId)) return `id:${providerEventId}`;
  return index === undefined ? `sha256:${bodyHash}` : `sha256:${bodyHash}:${index}`;
}

/** R29 m7: the most events one Touchbaze delivery may carry (beyond it the delivery is refused with 400). */
export const TOUCHBAZE_MAX_EVENTS = 100;

const CODE_TOKEN = /^[A-Za-z0-9_.-]{1,40}$/;
const DIGIT_RUN = /\d{4,}/;

/**
 * R28 M2 (CLAUDE.md 10, COM-15): the stored failure code of a Touchbaze callback. Only the provider's `errorCode` is read, and
 * only when it is a short code token (letters, digits, `_`, `.`, `-`, at most 40) without a run of four or more digits (a phone
 * number or a part of one); anything else is `touchbaze_failed`. The free-text `reason` is never read.
 */
export function touchbazeErrorCode(raw: unknown): string {
  if (typeof raw !== 'string' || !CODE_TOKEN.test(raw) || DIGIT_RUN.test(raw)) return 'touchbaze_failed';
  return `touchbaze_${raw.toLowerCase()}`;
}

/** R28 M5: the reference prefix of a send that has no message (a template test send; later the secret-message command). */
export const UNTRACKED_REFERENCE_PREFIX = 'untracked-';
export const untrackedReference = (id: string): string => `${UNTRACKED_REFERENCE_PREFIX}${id}`;
export const isUntrackedReference = (ref: string | null | undefined): boolean =>
  typeof ref === 'string' && ref.startsWith(UNTRACKED_REFERENCE_PREFIX);

export interface CallbackMove {
  readonly from: MessageStatus;
  readonly to: MessageStatus;
}

export type CallbackDecision =
  | { readonly kind: 'apply'; readonly moves: readonly CallbackMove[] }
  /** The message is still `queued` (transaction 2 has not recorded `sent`): applied right after it does. */
  | { readonly kind: 'wait' }
  | { readonly kind: 'unchanged'; readonly reason: 'late' | 'terminal' | 'not_a_status' };

const FORWARD: readonly MessageStatus[] = ['queued', 'sent', 'delivered', 'read'];

/**
 * ADR-0018: what a reported status does to a message in `current`. Forward only by rank; `failed` only from `sent` here (a message
 * still `queued` waits, so dispatch's transaction 2 stays the only writer of `queued -> sent` and its metering); a skipped step is
 * applied as the machine's own moves (`sent -> delivered -> read`), never as an illegal transition.
 */
export function decideCallback(current: MessageStatus, reported: CallbackStatus): CallbackDecision {
  if (reported === 'complaint' || reported === 'other') return { kind: 'unchanged', reason: 'not_a_status' };
  if (current === 'queued') return { kind: 'wait' };
  if (current === 'failed' || current === 'cancelled') return { kind: 'unchanged', reason: 'terminal' };
  if (reported === 'failed') {
    return current === 'sent'
      ? { kind: 'apply', moves: [{ from: 'sent', to: 'failed' }] }
      : { kind: 'unchanged', reason: 'late' };
  }
  const from = messageStatusRank(current) ?? 0;
  const to = messageStatusRank(reported) ?? 0;
  if (to <= from) return { kind: 'unchanged', reason: 'late' };
  const moves: CallbackMove[] = [];
  for (let r = from; r < to; r++) {
    const move = { from: FORWARD[r]!, to: FORWARD[r + 1]! };
    if (!messageMachine.transition(move.from, move.to).ok) throw new Error(`illegal callback move ${move.from}`);
    moves.push(move);
  }
  return { kind: 'apply', moves };
}

const APPLY_ORDER: Readonly<Record<CallbackStatus, number>> = {
  sent: 0,
  failed: 1,
  delivered: 2,
  read: 3,
  complaint: 4,
  other: 5,
};

/**
 * ADR-0018: the waiting callbacks of a message, in the order they are applied once `sent` is recorded: by rank (`failed` right
 * after `sent`, as it is reachable only from there), then by the provider's instant (unknown last), then by id.
 */
export function orderPendingCallbacks<
  C extends { readonly id: string; readonly status: CallbackStatus; readonly providerAt: Date | null },
>(list: readonly C[]): C[] {
  const at = (c: C) => c.providerAt?.getTime() ?? Number.POSITIVE_INFINITY;
  return [...list].sort(
    (a, b) =>
      APPLY_ORDER[a.status] - APPLY_ORDER[b.status] || at(a) - at(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

// ---------------------------------------------------------------- operational thresholds (stored settings) ------------------

/** ADR-0018: an unmatched callback is alerted only once it has waited this long (the stored setting's default). */
export const DEFAULT_UNMATCHED_GRACE_MINUTES = 15;
/** OQ-371 (R26): notices that waited on the tenant's preference backfill longer than this raise an ops alert. */
export const DEFAULT_BACKFILL_WAIT_ALERT_MINUTES = 30;

/** CLAUDE.md 1.12: a stored threshold is a whole number of minutes from 1 to 1440 (a day). */
export const isOpsMinutes = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 1440;

/** ADR-0018: callbacks received before this instant and still unmatched are past their grace period. */
export const unmatchedCutoff = (now: Date, graceMinutes: number): Date =>
  new Date(now.getTime() - graceMinutes * 60_000);

/** OQ-371 (R26): true when a notice requested at `occurredAt` has waited strictly longer than `minutes` at `now`. */
export const backfillWaitExceeded = (occurredAt: Date, now: Date, minutes: number): boolean =>
  now.getTime() - occurredAt.getTime() > minutes * 60_000;

/** R30 / OQ-381: unmatched callbacks are kept this many days after their alert; matched ones after processing (or matching). */
export const UNMATCHED_RETENTION_DAYS = 30;
export const MATCHED_RETENTION_DAYS = 90;
const DAY_MS = 86_400_000;

/** R30 / OQ-381: the instants before which stored callbacks are purged. */
export const callbackPurgeCutoffs = (
  now: Date,
): { readonly unmatchedAlertedBefore: Date; readonly matchedBefore: Date } => ({
  unmatchedAlertedBefore: new Date(now.getTime() - UNMATCHED_RETENTION_DAYS * DAY_MS),
  matchedBefore: new Date(now.getTime() - MATCHED_RETENTION_DAYS * DAY_MS),
});
