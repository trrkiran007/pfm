import { appError, AppErrorCodes, type RequestMeta } from '@propsquare/application-kernel';
import {
  DEFAULT_UNMATCHED_GRACE_MINUTES,
  callbackEventKey,
  callbackPurgeCutoffs,
  callbackProviderOfChannel,
  decideCallback,
  isCallbackProvider,
  isOpsMinutes,
  messageMachine,
  orderPendingCallbacks,
  unmatchedCutoff,
  type CallbackProvider,
  type MessageStatus,
  type NormalizedCallback,
} from '@propsquare/domain-communications';
import {
  err,
  isUuid,
  ok,
  type Clock,
  type DomainError,
  type IdGenerator,
  type Result,
} from '@propsquare/shared-kernel';
import type {
  CallbackOutcome,
  CallbackScopeResolver,
  CommunicationsOpsSettings,
  MessagingWebhookReader,
  ProviderCallbackRow,
  RematchCandidate,
  SnsSubscriptionConfirmer,
  StoredProviderCallback,
  UnmatchedCallbackStore,
  WebhookDelivery,
  WebhookLimiter,
} from './callback-ports';
import type { CommunicationsDeliveryTx, CommunicationsDeliveryUnitOfWork } from './delivery-ports';
import { CommunicationsEvents } from './events';
import type { CommunicationsMonitor } from './settings-ports';

/**
 * I7 slice 4 (COM-07, COM-15, ADR-0018 "Webhooks", OQ-144 pattern, OQ-333, NFR-08, NFR-13): provider status callbacks.
 *
 * The webhook use case verifies first (the reader), stores a projection and answers fast: a callback matched to a message is stored
 * under that message's tenant together with its outbox event (one transaction, ADR-0006); an unmatched one is kept without a tenant
 * through a SECURITY DEFINER function. The tenant is found only through the SECURITY DEFINER lookup (no tenant scan, no ps_system
 * read of message rows). The worker's consumer then applies the callback under the tenant's RLS; dispatch's transaction 2 applies
 * the callbacks that waited while the message was queued and re-matches the unmatched ones of the provider id it records.
 */

/** ADR-0006: the inbox consumer of stored callbacks (stable: part of the dedupe key). */
export const PROVIDER_CALLBACK_CONSUMER = 'communications.provider-callback';
/** NFR-13: counter and alert of deliveries whose signature does not verify (attributes: provider and reason codes only). */
export const WEBHOOK_VERIFICATION_FAILED_METRIC = 'messaging_webhook_verification_failed';
export const WEBHOOK_VERIFICATION_FAILED_ALERT = 'messaging_webhook_verification_failed';
/** ADR-0018: a callback still unmatched after the grace period (I7.md "Alerts: unmatched webhook"). */
export const WEBHOOK_UNMATCHED_ALERT = 'webhook_unmatched';
/** NFR-07: signed deliveries per provider per minute (a flood beyond it is 429; the provider retries). */
export const MESSAGING_WEBHOOKS_PER_MINUTE = 3000;
/** NFR-07 (OQ-143 pattern): unknown providers and failed signatures per source address per minute. */
export const MESSAGING_WEBHOOK_SOURCE_FAILURES_PER_MINUTE = 60;
/** R29 m2: verified deliveries that are not a documented callback shape (per provider; a rate rule alerts on it). */
export const MESSAGING_CALLBACK_UNREADABLE_METRIC = 'messaging_callback_unreadable';
/** R28 M5: callbacks of untracked sends (template test sends), skipped (per provider). */
export const MESSAGING_CALLBACK_UNTRACKED_METRIC = 'messaging_callback_untracked';
/** R30 / OQ-375: SES complaints per tenant (recorded only; a rate rule alerts on it; no suppression list in MVP). */
export const EMAIL_COMPLAINT_METRIC = 'email_complaint';
/** R30 / OQ-379: a failed message that the provider reported as sent, delivered or read (failed stays terminal). */
export const MESSAGE_FAILED_BUT_REPORTED_ALERT = 'message_failed_but_reported_delivered';
/** R28 M1: the most unmatched callbacks one run of the platform check re-matches. */
export const REMATCH_BATCH = 500;
const REPORTED_DELIVERY: ReadonlySet<string> = new Set(['sent', 'delivered', 'read']);

export interface MessagingWebhookDeps {
  readonly uow: CommunicationsDeliveryUnitOfWork;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly reader: MessagingWebhookReader;
  readonly scopes: CallbackScopeResolver;
  readonly subscriptions: SnsSubscriptionConfirmer;
  readonly limiter: WebhookLimiter;
  readonly monitor: CommunicationsMonitor;
  readonly settings: CommunicationsOpsSettings;
}

const sourceKey = (meta: RequestMeta) => `messaging-webhook-source:${meta.ip ?? 'unknown'}`;

const limited = (window: string, limit: number) =>
  err(appError(AppErrorCodes.RATE_LIMITED, 'Too many requests; try again later', [{ window, limit }]));

export class MessagingWebhookService {
  constructor(private readonly d: MessagingWebhookDeps) {}

  /**
   * One delivery to `POST /webhooks/messaging/{provider}`. An unknown or disabled provider is 404; a bad or missing signature is
   * 401, writes nothing, is counted and alerted; both count against the source address (429 past the limit). A signed delivery
   * counts against the provider's limit; its callbacks are stored and the answer is 200 with how many were received.
   */
  async receive(
    providerParam: string,
    delivery: WebhookDelivery,
    meta: RequestMeta,
  ): Promise<Result<{ readonly received: number }, DomainError>> {
    // R28 M4: a source past its failure limit is refused before anything else (no certificate fetch for a forged flood).
    const source = await this.d.limiter.peek(sourceKey(meta), MESSAGING_WEBHOOK_SOURCE_FAILURES_PER_MINUTE, 60);
    if (!source.allowed) return limited('1m', MESSAGING_WEBHOOK_SOURCE_FAILURES_PER_MINUTE);
    if (!isCallbackProvider(providerParam) || !this.d.reader.enabled(providerParam))
      return this.sourceFailure(meta, appError(AppErrorCodes.NOT_FOUND, 'Not found'));
    const provider = providerParam;
    const reading = await this.d.reader.read(provider, delivery);
    if (!reading.valid) {
      // R29 m3: counted (ids only); WEBHOOK_VERIFICATION_FAILED_ALERT is a rate rule on this counter, never one alert per request.
      this.d.monitor.count(WEBHOOK_VERIFICATION_FAILED_METRIC, { provider, reason: reading.reason });
      return this.sourceFailure(
        meta,
        appError(AppErrorCodes.MESSAGING_WEBHOOK_SIGNATURE_INVALID, 'The webhook signature does not verify'),
      );
    }
    const hit = await this.d.limiter.hit(`messaging-webhook:${provider}`, MESSAGING_WEBHOOKS_PER_MINUTE, 60);
    if (!hit.allowed) return limited('1m', MESSAGING_WEBHOOKS_PER_MINUTE);
    switch (reading.kind) {
      case 'unreadable':
        this.d.monitor.count(MESSAGING_CALLBACK_UNREADABLE_METRIC, { provider });
        return err(appError(AppErrorCodes.VALIDATION_FAILED, 'The callback is not a status the provider documents'));
      case 'ignored':
        return ok({ received: 0 });
      case 'subscription': {
        const confirmed = await this.d.subscriptions.confirm(reading.subscribeUrl).catch(() => false);
        this.d.monitor.count('messaging_sns_subscription', { provider, confirmed: String(confirmed) });
        return ok({ received: 0 });
      }
      case 'callbacks': {
        for (let i = 0; i < (reading.untracked ?? 0); i++)
          this.d.monitor.count(MESSAGING_CALLBACK_UNTRACKED_METRIC, { provider });
        // R28 M3: an item of a batch is keyed by its index too (a batch without provider event ids keeps every item).
        const batch = reading.callbacks.length > 1;
        for (const [i, cb] of reading.callbacks.entries())
          await this.store(provider, reading.bodyHash, cb, batch ? i : undefined);
        return ok({ received: reading.callbacks.length });
      }
    }
  }

  private async store(
    provider: CallbackProvider,
    bodyHash: string,
    cb: NormalizedCallback,
    index: number | undefined,
  ): Promise<void> {
    const clientReference = cb.clientReference && isUuid(cb.clientReference) ? cb.clientReference : null;
    const row: ProviderCallbackRow = {
      id: this.d.ids.next(),
      provider,
      eventKey: callbackEventKey(provider, cb.providerEventId, bodyHash, index),
      messageId: null,
      clientReference,
      providerMessageId: cb.providerMessageId,
      status: cb.status,
      errorCode: cb.errorCode,
      providerAt: cb.providerAt,
      bodyHash,
      receivedAt: this.d.clock.now(),
    };
    // R28 M1: the lookup and (no match) the unmatched record in one tenantless transaction under the provider-id lock.
    const { scope } = await this.d.scopes.resolveOrRecord(row);
    if (!scope) {
      this.d.monitor.count('messaging_callback', { provider, matched: 'false' });
      return;
    }
    await this.d.uow.run({ tenantId: scope.tenantId, propertyId: scope.propertyId, userId: null }, async (tx) => {
      const inserted = await tx.callbacks.insert({ ...row, propertyId: scope.propertyId, messageId: scope.messageId });
      if (!inserted) return;
      await tx.outbox.append({
        type: CommunicationsEvents.ProviderCallbackReceived,
        tenantId: scope.tenantId,
        propertyId: scope.propertyId,
        aggregateId: row.id,
        payload: { callbackId: row.id, messageId: scope.messageId },
      });
    });
    this.d.monitor.count('messaging_callback', { provider, matched: 'true' });
  }

  /** OQ-143 pattern / NFR-07: an unknown provider or a failed signature counts against its source address. */
  private async sourceFailure(
    meta: RequestMeta,
    error: DomainError,
  ): Promise<Result<{ readonly received: number }, DomainError>> {
    const hit = await this.d.limiter.hit(sourceKey(meta), MESSAGING_WEBHOOK_SOURCE_FAILURES_PER_MINUTE, 60);
    if (!hit.allowed) return limited('1m', MESSAGING_WEBHOOK_SOURCE_FAILURES_PER_MINUTE);
    return err(error);
  }
}

// ---------------------------------------------------------------- applying a callback ----------------------------------------

export interface AppliedCallback {
  readonly outcome: CallbackOutcome | 'waiting';
  readonly status: MessageStatus;
}

/**
 * ADR-0018: one stored callback applied to its message, both locked by the caller (message first, then the callback). Each move is
 * checked by the message machine and written with `AND status = <from>` (R25 m4), with one `message_event` per move; a failure
 * carries the provider's code. A callback for a queued message waits (left unprocessed).
 */
export async function applyCallback(
  tx: CommunicationsDeliveryTx,
  d: { readonly ids: IdGenerator },
  message: { readonly id: string; readonly status: MessageStatus },
  cb: StoredProviderCallback,
  at: Date,
): Promise<AppliedCallback> {
  const decision = decideCallback(message.status, cb.status);
  if (decision.kind === 'wait') return { outcome: 'waiting', status: message.status };
  if (decision.kind === 'unchanged') {
    const outcome: CallbackOutcome = decision.reason === 'not_a_status' ? 'recorded' : 'unchanged';
    await tx.callbacks.markProcessed(cb.id, outcome, at);
    return { outcome, status: message.status };
  }
  let status = message.status;
  let movedAny = false;
  for (const move of decision.moves) {
    if (!messageMachine.transition(move.from, move.to).ok) throw new Error(`illegal message move ${move.from}`);
    const code = move.to === 'failed' ? (cb.errorCode ?? 'provider_failed') : null;
    const moved = await tx.messages.setStatus(message.id, move, move.to === 'failed' ? { failureCode: code } : {});
    if (!moved) break;
    movedAny = true;
    await tx.messages.appendEvent({
      id: d.ids.next(),
      messageId: message.id,
      fromStatus: move.from,
      toStatus: move.to,
      code,
      at,
    });
    status = move.to;
  }
  // R29 m8: a move the guarded write refused (the row was no longer in `from`) applied nothing: recorded as unchanged.
  const outcome: CallbackOutcome = movedAny ? 'applied' : 'unchanged';
  await tx.callbacks.markProcessed(cb.id, outcome, at);
  return { outcome, status };
}

/**
 * R30 / OQ-379: `failed` is terminal. When dispatch fails a message, the callbacks that waited for it are closed as unchanged in the
 * same transaction; answers whether one of them reported the message sent, delivered or read (the caller alerts).
 */
export async function closeWaitingCallbacks(
  tx: CommunicationsDeliveryTx,
  messageId: string,
  at: Date,
): Promise<boolean> {
  let reported = false;
  for (const cb of await tx.callbacks.pendingOf(messageId)) {
    await tx.callbacks.markProcessed(cb.id, 'unchanged', at);
    if (REPORTED_DELIVERY.has(cb.status)) reported = true;
  }
  return reported;
}

/**
 * ADR-0018 transaction 2 of dispatch, right after `sent` is recorded (before metering, its last statement): the unmatched callbacks
 * of the provider id just recorded are matched to the message, then every callback that waited is applied in rank order. Answers
 * the message's status afterwards.
 */
export async function applyWaitingCallbacks(
  tx: CommunicationsDeliveryTx,
  d: { readonly ids: IdGenerator },
  message: { readonly id: string; readonly channel: string },
  providerMessageId: string | null,
  at: Date,
): Promise<MessageStatus> {
  const provider = callbackProviderOfChannel(message.channel);
  if (provider && providerMessageId) await tx.callbacks.matchUnmatched(provider, providerMessageId, message.id);
  let status: MessageStatus = 'sent';
  const pending = await tx.callbacks.pendingOf(message.id);
  for (const cb of orderPendingCallbacks(pending))
    status = (await applyCallback(tx, d, { id: message.id, status }, cb, at)).status;
  return status;
}

export type ProcessedCallback =
  | { readonly outcome: CallbackOutcome | 'waiting'; readonly status: MessageStatus }
  | { readonly outcome: 'duplicate' | 'missing'; readonly status: null };

/**
 * I7 slice 4 (ADR-0018): the worker's consumer of `communications.provider-callback.received.v1`. Runs as ps_app under the tenant
 * the job names (RLS): a callback of another tenant is simply not found. Idempotent through the inbox and the callback's processed
 * mark; locks the message before the callback, the order dispatch's transaction 2 uses, so the two never deadlock.
 */
export class CallbackProcessor {
  constructor(
    private readonly d: {
      readonly uow: CommunicationsDeliveryUnitOfWork;
      readonly ids: IdGenerator;
      readonly clock: Clock;
      readonly monitor: CommunicationsMonitor;
    },
  ) {}

  async process(input: {
    readonly eventId: string;
    readonly tenantId: string;
    readonly propertyId: string | null;
    readonly callbackId: string;
  }): Promise<ProcessedCallback> {
    const { tenantId } = input;
    const now = this.d.clock.now();
    const r = await this.d.uow.run(
      { tenantId, propertyId: input.propertyId, userId: null },
      async (
        tx,
      ): Promise<{
        result: ProcessedCallback;
        channel: string | null;
        complaint: boolean;
        failedButReported: { messageId: string; channel: string } | null;
      }> => {
        const none = { channel: null, complaint: false, failedButReported: null };
        if (await tx.inbox.seen(PROVIDER_CALLBACK_CONSUMER, input.eventId))
          return { result: { outcome: 'duplicate', status: null }, ...none };
        const seen = await tx.callbacks.get(input.callbackId);
        const message = seen?.messageId ? await tx.messages.lock(seen.messageId) : null;
        const cb = message ? await tx.callbacks.lock(input.callbackId) : null;
        await tx.inbox.record(PROVIDER_CALLBACK_CONSUMER, input.eventId, tenantId);
        if (!seen || !message || !cb) return { result: { outcome: 'missing', status: null }, ...none };
        if (cb.processedAt !== null) return { result: { outcome: 'duplicate', status: null }, ...none };
        const applied = await applyCallback(tx, this.d, message, cb, now);
        return {
          result: applied,
          channel: applied.outcome === 'applied' ? message.channel : null,
          complaint: cb.status === 'complaint' && cb.provider === 'ses',
          failedButReported:
            message.status === 'failed' && REPORTED_DELIVERY.has(cb.status)
              ? { messageId: message.id, channel: message.channel }
              : null,
        };
      },
    );
    // NFR-13: messages by channel and status (a failure counts for the notification failure-rate alert).
    if (r.channel && r.result.status)
      this.d.monitor.count('notification_message', { tenantId, channel: r.channel, status: r.result.status });
    if (r.complaint) this.d.monitor.count(EMAIL_COMPLAINT_METRIC, { tenantId });
    if (r.failedButReported)
      this.d.monitor.alert(MESSAGE_FAILED_BUT_REPORTED_ALERT, { tenantId, ...r.failedButReported });
    return r.result;
  }
}

/**
 * ADR-0018: the platform job that alerts callbacks still unmatched after the grace period (the stored setting, 15 minutes by
 * default). It reads no message row and names no tenant: the unmatched callbacks have none. Each callback is alerted once.
 */
export interface UnmatchedCallbackCheckDeps {
  readonly uow: CommunicationsDeliveryUnitOfWork;
  readonly unmatched: UnmatchedCallbackStore;
  readonly settings: CommunicationsOpsSettings;
  readonly clock: Clock;
  readonly monitor: CommunicationsMonitor;
}

export class UnmatchedCallbackCheck {
  constructor(private readonly d: UnmatchedCallbackCheckDeps) {}

  async run(): Promise<{ readonly alerted: number }> {
    await this.rematch();
    const stored = await this.d.settings.get().catch(() => null);
    const minutes = isOpsMinutes(stored?.unmatchedGraceMinutes)
      ? stored.unmatchedGraceMinutes
      : DEFAULT_UNMATCHED_GRACE_MINUTES;
    const now = this.d.clock.now();
    const overdue = await this.d.unmatched.alertOverdue(unmatchedCutoff(now, minutes), now);
    let alerted = 0;
    for (const o of overdue) {
      if (o.count <= 0) continue;
      this.d.monitor.alert(WEBHOOK_UNMATCHED_ALERT, { provider: o.provider, count: String(o.count) });
      alerted += o.count;
    }
    return { alerted };
  }

  /**
   * R28 M1: before anything is alerted, the unmatched callbacks the lookup now resolves are matched in their tenant's transaction
   * (the definer function re-checks tenant and provider id) and each gets its `provider-callback.received` event there.
   */
  private async rematch(): Promise<void> {
    const candidates = await this.d.unmatched.rematchCandidates(REMATCH_BATCH);
    const byTenant = new Map<string, Map<string, RematchCandidate>>();
    for (const c of candidates) {
      const groups = byTenant.get(c.tenantId) ?? new Map<string, RematchCandidate>();
      const key = `${c.provider}|${c.providerMessageId}|${c.messageId}`;
      if (!groups.has(key)) groups.set(key, c);
      byTenant.set(c.tenantId, groups);
    }
    for (const [tenantId, groups] of byTenant)
      await this.d.uow.run({ tenantId, propertyId: null, userId: null }, async (tx) => {
        for (const g of groups.values()) {
          const matched = await tx.callbacks.matchUnmatched(g.provider, g.providerMessageId, g.messageId);
          for (const callbackId of matched)
            await tx.outbox.append({
              type: CommunicationsEvents.ProviderCallbackReceived,
              tenantId,
              propertyId: g.propertyId,
              aggregateId: callbackId,
              payload: { callbackId, messageId: g.messageId },
            });
        }
      });
  }
}

/** R30 / OQ-381: the platform job that purges stored callbacks past their retention (through the definer function). */
export class CallbackPurge {
  constructor(private readonly d: Pick<UnmatchedCallbackCheckDeps, 'unmatched' | 'clock'>) {}

  run(): Promise<{ readonly unmatched: number; readonly matched: number }> {
    return this.d.unmatched.purge(callbackPurgeCutoffs(this.d.clock.now()));
  }
}
