import type { CallbackProvider, CallbackStatus, NormalizedCallback } from '@propsquare/domain-communications';

/**
 * I7 slice 4 (COM-07, COM-15, ADR-0018 "Webhooks", OQ-144 pattern, OQ-333): the ports of provider status callbacks. A callback is
 * stored as a projection (ids, a status, a code, instants and a body hash; never an address, number or text). A matched callback
 * lives under its message's tenant (RLS); an unmatched one has no tenant yet and is reached only through SECURITY DEFINER functions
 * that return or change nothing but what they name (ADR-0016 pattern).
 */

/** What a processed callback did: moved the message, changed nothing, or was recorded only (a complaint, a delay). */
export type CallbackOutcome = 'applied' | 'unchanged' | 'recorded';

/** The projection of one callback (migration 0124). */
export interface ProviderCallbackRow {
  readonly id: string;
  readonly provider: CallbackProvider;
  /** BR-COM-02: `id:<provider event id>` or `sha256:<body hash>` (callbackEventKey); unique per provider. */
  readonly eventKey: string;
  /** Our message, once matched; null while unmatched. */
  readonly messageId: string | null;
  readonly clientReference: string | null;
  readonly providerMessageId: string | null;
  readonly status: CallbackStatus;
  readonly errorCode: string | null;
  readonly providerAt: Date | null;
  readonly bodyHash: string;
  readonly receivedAt: Date;
}

export interface StoredProviderCallback extends ProviderCallbackRow {
  readonly propertyId: string | null;
  readonly processedAt: Date | null;
  readonly outcome: CallbackOutcome | null;
}

/** The callbacks of the tenant in scope (RLS), inside a communications delivery transaction. */
export interface ProviderCallbackRepository {
  /** A matched callback with its message. False when the provider's event is stored already (a repeated delivery). */
  insert(
    row: ProviderCallbackRow & { readonly propertyId: string | null; readonly messageId: string },
  ): Promise<boolean>;
  /** The callback without a lock (to find its message, locked first); null when it is not this tenant's. */
  get(id: string): Promise<StoredProviderCallback | null>;
  /** The callback under its lock (`FOR UPDATE`); null when it is not this tenant's (or does not exist). */
  lock(id: string): Promise<StoredProviderCallback | null>;
  /** The matched callbacks of the message not processed yet (they waited while it was queued), locked. */
  pendingOf(messageId: string): Promise<StoredProviderCallback[]>;
  markProcessed(id: string, outcome: CallbackOutcome, at: Date): Promise<void>;
  /**
   * ADR-0018 re-match (transaction 2 of dispatch): the unmatched callbacks of the provider's message id are matched to this
   * tenant's message, which must carry that provider id (checked by the SECURITY DEFINER function). Returns their ids.
   */
  matchUnmatched(provider: CallbackProvider, providerMessageId: string, messageId: string): Promise<readonly string[]>;
}

/** The headers of a delivery, lower-cased, and its exact body (the signature covers those bytes). */
export interface WebhookDelivery {
  readonly rawBody: Uint8Array;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

/** Why a delivery was not accepted as signed (logged as a code only, never with the body). */
export type WebhookFailureReason =
  'missing_signature' | 'bad_signature' | 'untrusted_certificate' | 'stale_message' | 'foreign_topic';

/**
 * What the provider's reader found. Only a `valid` reading has had its signature verified. `unreadable`: signed, but not a callback
 * shape the provider documents (400); `ignored`: signed and not a status (an SNS unsubscribe confirmation).
 */
export type WebhookReading =
  | { readonly valid: false; readonly reason: WebhookFailureReason }
  | {
      readonly valid: true;
      readonly bodyHash: string;
      readonly kind: 'callbacks';
      readonly callbacks: readonly NormalizedCallback[];
      /** R28 M5: callbacks of untracked sends (no message: a template test send) the reader left out; counted only. */
      readonly untracked?: number;
    }
  | { readonly valid: true; readonly bodyHash: string; readonly kind: 'subscription'; readonly subscribeUrl: string }
  | { readonly valid: true; readonly bodyHash: string; readonly kind: 'ignored' }
  | { readonly valid: true; readonly bodyHash: string; readonly kind: 'unreadable' };

/** Infrastructure: the signature check and the payload parsing of each provider (platform-level secrets, OQ-333). */
export interface MessagingWebhookReader {
  /** False when the provider's webhook settings are not configured here (its route then answers 404, fail closed). */
  enabled(provider: CallbackProvider): boolean;
  read(provider: CallbackProvider, delivery: WebhookDelivery): Promise<WebhookReading>;
}

/** ADR-0018: an SNS subscription is confirmed only at the pinned SNS host of the configured region (the adapter checks it). */
export interface SnsSubscriptionConfirmer {
  confirm(subscribeUrl: string): Promise<boolean>;
}

/** The tenant, the property and the message of a callback (the SECURITY DEFINER lookup answers nothing else). */
export interface CallbackScope {
  readonly tenantId: string;
  readonly propertyId: string | null;
  readonly messageId: string;
}

/** ADR-0018 / ADR-0016: the SECURITY DEFINER lookup of a callback's message, and the unmatched record when there is none. */
export interface CallbackScopeResolver {
  /**
   * R28 M1: one tenantless transaction holding the provider-id lock (`pg_advisory_xact_lock` on provider and provider message id,
   * also taken by dispatch's transaction 2 before its re-match): the lookup, then, when no message matches, the callback recorded
   * unmatched. `recorded` is false when the provider's event is stored already (or when a scope was found: the caller stores it).
   */
  resolveOrRecord(
    row: ProviderCallbackRow,
  ): Promise<{ readonly scope: CallbackScope | null; readonly recorded: boolean }>;
}

/** R28 M1: an unmatched callback whose provider id now names exactly one message (found by the platform check). */
export interface RematchCandidate {
  readonly callbackId: string;
  readonly provider: CallbackProvider;
  readonly providerMessageId: string;
  readonly tenantId: string;
  readonly propertyId: string | null;
  readonly messageId: string;
}

/** ADR-0018: the platform side of unmatched callbacks (no tenant yet), through SECURITY DEFINER functions only (ps_system). */
export interface UnmatchedCallbackStore {
  /** R28 M1: at most `limit` unmatched callbacks that the lookup now resolves (the re-match runs in each tenant's transaction). */
  rematchCandidates(limit: number): Promise<readonly RematchCandidate[]>;
  /** R30 / OQ-381: deletes unmatched callbacks alerted before the first cutoff and matched ones processed (or matched) before the second. */
  purge(cutoffs: {
    readonly unmatchedAlertedBefore: Date;
    readonly matchedBefore: Date;
  }): Promise<{ readonly unmatched: number; readonly matched: number }>;
  /**
   * The callbacks received before `receivedBefore` that are still unmatched and not alerted yet are marked alerted at `at`;
   * answers their count per provider (each callback is alerted once).
   */
  alertOverdue(
    receivedBefore: Date,
    at: Date,
  ): Promise<ReadonlyArray<{ readonly provider: CallbackProvider; readonly count: number }>>;
}

/** CLAUDE.md 1.12: the stored operational thresholds of Communications (platform level), with the BRD/ADR defaults. */
export interface OpsThresholds {
  readonly unmatchedGraceMinutes: number;
  readonly backfillWaitAlertMinutes: number;
}

export interface CommunicationsOpsSettings {
  get(): Promise<OpsThresholds>;
}

/** R28 M4: the webhook's limiter can look at a key's count without adding to it (the source limit before any certificate fetch). */
export interface WebhookLimiter {
  hit(key: string, limit: number, windowSeconds: number): Promise<{ readonly allowed: boolean }>;
  peek(key: string, limit: number, windowSeconds: number): Promise<{ readonly allowed: boolean }>;
}
