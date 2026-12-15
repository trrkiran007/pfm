import {
  afterFailedAttempt,
  catalogueEntry,
  duesReminderRuleDecision,
  duesReminderSendDecision,
  DUES_REMINDER_RULE_KIND,
  isReceiptPdf,
  parseReminderSourceKey,
  MAX_SEND_ATTEMPTS,
  supersedingWhatsAppMapping,
  effectivePreference,
  effectiveTemplates,
  leaseUntil,
  maskEmail,
  maskPhone,
  messageMachine,
  noticeMergeValues,
  quietHoursHoldFor,
  quietWindowEnd,
  QUIET_HOURS_HELD_FOR,
  renderTemplate,
  renderWhatsApp,
  sendDeadline,
  usageMonth,
  whatsAppSkipReason,
  type DuesReminderSendDecision,
  type MessageCancelReason,
  type MessageStatus,
} from '@propsquare/domain-communications';
import { applyWaitingCallbacks, closeWaitingCallbacks, MESSAGE_FAILED_BUT_REPORTED_ALERT } from './callbacks';
import { isUuid } from '@propsquare/shared-kernel';
import type { CommunicationsDeliveryTx, DeliveryDeps, MessageRow, SendAttemptResult } from './delivery-ports';
import type { EmailAttachment } from './ports';
import { resolveNotices } from './notice-facts';
import type { StoredWhatsAppMapping } from './ports';
import { meterAcceptedSend, type MeteringOutcome } from './settings-services';
import { DUES_REMINDER_TEMPLATE_KEY, effectiveRule } from './reminders';
import {
  QUIET_HOURS_FLAG_UNAVAILABLE,
  QUIET_HOURS_HELD_METRIC,
  QUIET_HOURS_PROPERTY_MISSING,
  QUIET_HOURS_RELEASED_METRIC,
  QUIET_HOURS_ZONE_CONSUMER,
  quietHoursInputOf,
  quietHoursOn,
  quietZoneOf,
  scheduleMoved,
} from './quiet-hours';
import type { MovedHold } from './settings-ports';

/** I7 slice 5 (OQ-322): the receipt notices whose email attaches the receipt PDF (the copy's for a duplicate). */
export const RECEIPT_ATTACHMENT_KEYS: ReadonlySet<string> = new Set([
  'receivables.receipt.issued',
  'receivables.receipt.provisional',
  'receivables.receipt.cancelled',
  'receivables.receipt.duplicate',
]);

/**
 * OQ-322: the receipt (and duplicate copy) whose PDF an email of this notice attaches, by UUID only; null for any other notice or
 * channel (WhatsApp sends the link only).
 */
export function receiptAttachmentOf(
  templateKey: string,
  channel: string,
  data: Readonly<Record<string, unknown>>,
): { readonly receiptId: string; readonly reprintId: string | null } | null {
  if (channel !== 'email' || !RECEIPT_ATTACHMENT_KEYS.has(templateKey) || !isUuid(data.receiptId)) return null;
  const reprintId = templateKey === 'receivables.receipt.duplicate' && isUuid(data.reprintId) ? data.reprintId : null;
  return { receiptId: data.receiptId as string, reprintId: reprintId as string | null };
}

/** OQ-394 (R35): the receipt version a receipt notice names (`receiptVersion`), or null. */
export function receiptVersionOf(data: Readonly<Record<string, unknown>>): number | null {
  const v = data.receiptVersion;
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 ? v : null;
}

export type ReceiptAttachmentDecision =
  | { readonly kind: 'attach'; readonly content: Uint8Array }
  | { readonly kind: 'retry' }
  | { readonly kind: 'link_only'; readonly reason: 'not_current' | 'invalid_pdf' | 'not_rendered' };

/**
 * OQ-394 (R35) / R32 m3: what the email of a receipt notice carries. The named version's PDF when current and valid (5 MB at most,
 * `%PDF`); link-only when the receipt moved on or the file is not a valid PDF; while it is not rendered the send is retried, and
 * on the last attempt it goes link-only (the receipt link is always in the text), never lost.
 */
export function receiptAttachmentDecision(
  answer: { readonly fileName: string; readonly content: Uint8Array } | 'not_current' | null,
  attempt: number,
  maxAttempts: number,
): ReceiptAttachmentDecision {
  if (answer === 'not_current') return { kind: 'link_only', reason: 'not_current' };
  if (answer === null)
    return attempt >= maxAttempts ? { kind: 'link_only', reason: 'not_rendered' } : { kind: 'retry' };
  return isReceiptPdf(answer.content)
    ? { kind: 'attach', content: answer.content }
    : { kind: 'link_only', reason: 'invalid_pdf' };
}

/** OQ-322: the attachment's file name: never a document number (ADR-0008). */
export const RECEIPT_ATTACHMENT_FILE_NAME = 'receipt.pdf';

/** ADR-0018 sweep: a queued message older than this that nobody claimed (the queued event was lost) is swept. */
export const STRANDED_AFTER_MS = 2 * 60 * 1000;
export const SWEEP_BATCH = 100;

export type DispatchOutcome =
  | { readonly status: 'sent'; readonly providerMessageId: string | null }
  | { readonly status: 'retry'; readonly notBefore: Date; readonly code: string }
  | { readonly status: 'failed'; readonly code: string }
  | { readonly status: 'cancelled'; readonly reason: MessageCancelReason }
  /** I7 slice 8 (COM-09): the send-time re-check found the property's quiet hours open: held until `notBefore`, no attempt spent. */
  | { readonly status: 'held'; readonly notBefore: Date }
  /** Not claimable now: sent or failed already, held, or leased by another dispatcher (BR-COM-02: sends once). */
  | { readonly status: 'skipped' }
  /** Our lease expired and another dispatcher took the message over; our answer was not recorded. */
  | { readonly status: 'superseded' };

const attachmentUnavailable: SendAttemptResult = { ok: false, failure: 'transient', code: 'attachment_unavailable' };
/** BR-COM-03 (I7 slice 6): Receivables gave no state for a dues reminder's invoice: retried (BR-COM-04), never sent on a guess. */
const invoiceUnavailable: SendAttemptResult = { ok: false, failure: 'transient', code: 'invoice_unavailable' };

type Prepared =
  | {
      readonly kind: 'send';
      readonly send: (deadline: Date) => Promise<SendAttemptResult>;
      readonly masked: string | null;
    }
  | { readonly kind: 'fail'; readonly code: string; readonly masked: string | null; readonly alert?: string };

/**
 * I7 slice 3 (COM-01, BR-COM-02, BR-COM-04, BR-COM-06, ADR-0018 "Dispatch"): one send attempt of one message.
 *
 * Transaction 1 claims the message `FOR UPDATE SKIP LOCKED` (queued, hold passed, lease expired), re-checks the send-time
 * conditions (the recipient still opted in, the property not archived; otherwise `cancelled`), records the attempt and the lease,
 * and commits. The contact and display facts are then read through published queries, the message is rendered, and the
 * provider is called with no transaction open, our message id as its client reference. Transaction 2 records `sent` with the
 * provider id and meters the send as its last statement (ADR-0018 addendum A), or records the failure: a transient one is retried
 * after the backoff (3 retries), a permanent one fails at once with its code. The ops alert of a plan limit is raised after
 * transaction 2 commits, only by the send that stored the month's marker.
 */
/**
 * R25 m4: one status move, checked against the message machine first (an illegal move is a defect, thrown), then applied by the
 * store only from `from` (`AND status = $from`). False when the row was no longer in `from` (superseded).
 */
async function move(
  tx: CommunicationsDeliveryTx,
  id: string,
  from: MessageStatus,
  to: MessageStatus,
  fields: Parameters<CommunicationsDeliveryTx['messages']['setStatus']>[2],
): Promise<boolean> {
  const checked = messageMachine.transition(from, to);
  if (!checked.ok) throw new Error(`illegal message move ${from} -> ${to}`);
  return tx.messages.setStatus(id, { from, to }, fields);
}

export class DispatchService {
  constructor(private readonly d: DeliveryDeps) {}

  async dispatch(input: {
    readonly tenantId: string;
    readonly propertyId: string | null;
    readonly messageId: string;
  }): Promise<DispatchOutcome> {
    const { tenantId, propertyId, messageId } = input;
    // I7 slice 8 (COM-09): the flag `com.quiet_hours` is read with the property facts, before any transaction opens.
    const [facts, quietOn] = await Promise.all([
      propertyId ? this.d.properties.facts(tenantId, [propertyId]) : Promise.resolve([]),
      propertyId
        ? quietHoursOn(this.d.quietHoursFlag, tenantId, { monitor: this.d.monitor, stage: 'dispatch' })
        : Promise.resolve(false),
    ]);
    const property = propertyId ? (facts.find((p) => p.id === propertyId) ?? null) : null;
    const now = this.d.clock.now();
    const scope = { tenantId, propertyId, userId: null };

    // ---- transaction 1: claim, re-check, attempt and lease ----
    const claimed = await this.d.uow.run(scope, async (tx) => {
      const row = await tx.messages.claim(messageId, now);
      if (!row) return null;
      const cancel = async (reason: MessageCancelReason) => {
        if (!(await move(tx, row.id, 'queued', 'cancelled', { failureCode: reason }))) return null;
        await tx.messages.appendEvent({
          id: this.d.ids.next(),
          messageId: row.id,
          fromStatus: 'queued',
          toStatus: 'cancelled',
          code: reason,
          at: now,
        });
        return { cancelled: reason, channel: row.channel } as const;
      };
      if (property?.status === 'archived') return cancel('property_archived');
      // R43 / OQ-407: a queued or held dues reminder is sent only while the property's effective rule is enabled and still
      // names its offset; otherwise it is cancelled (rule_disabled). In-app items already written stay. Read only under the
      // message's property scope (a tenant-wide read would see other properties' own rules).
      if (row.templateKey === DUES_REMINDER_TEMPLATE_KEY && propertyId && row.propertyId === propertyId) {
        const rule = effectiveRule(await tx.reminderRules.listVisible(DUES_REMINDER_RULE_KIND));
        const offset = parseReminderSourceKey(row.sourceEventId)?.offsetDays ?? null;
        if (duesReminderRuleDecision(rule, offset).kind === 'cancel') return cancel('rule_disabled');
      }
      if (row.notificationType) {
        const prefs = (await tx.preferences.get({ kind: row.recipientKind, id: row.recipientId }))?.entries ?? [];
        if (!effectivePreference(prefs, row.notificationType, row.channel)) return cancel('opted_out');
      }
      // I7 slice 8 (COM-09, OQ-451): the send-time re-check. A message claimed while the property's window is open (a retry that
      // fell due in it, a message queued just before it, or one a settings change released) is held again until the window
      // ends: no attempt is spent and it is never dropped. Only under the message's own property scope.
      if (quietOn && tx.quietHolds && propertyId && row.propertyId === propertyId) {
        const quietHours = await quietHoursInputOf({
          on: quietOn,
          setting: (await tx.channelSettings.get())?.quietHours,
          timeZone: property?.timezone,
          bypass: tx.quietHoursBypass,
          monitor: this.d.monitor,
          tenantId,
          stage: 'dispatch',
        });
        const until = quietHoursHoldFor({
          type: row.notificationType,
          templateKey: row.templateKey,
          channel: row.channel,
          quietHours,
          now,
        });
        if (until) {
          if (!(await tx.quietHolds.hold(row.id, until))) return null;
          // O5 (COM-07): the delivery log shows the re-hold; R54: its timed dispatch at the window end, in this transaction.
          await tx.messages.appendEvent({
            id: this.d.ids.next(),
            messageId: row.id,
            fromStatus: 'queued',
            toStatus: 'queued',
            code: QUIET_HOURS_HELD_FOR,
            at: now,
          });
          await scheduleMoved(tx.outbox, tenantId, [
            { id: row.id, propertyId: row.propertyId, channel: row.channel, notBefore: until },
          ]);
          return { held: until, channel: row.channel } as const;
        }
      }
      const attempts = row.attempts + 1;
      await tx.messages.recordAttempt(row.id, attempts, leaseUntil(now));
      const templates =
        row.channel === 'email'
          ? effectiveTemplates(
              (await tx.templates.listVisible({ templateKey: row.templateKey, channel: 'email' })).filter(
                (t) => !t.deletedAt,
              ),
            )
          : [];
      const whatsappRows =
        row.channel === 'whatsapp'
          ? effectiveTemplates(
              (await tx.templates.listVisible({ templateKey: row.templateKey, channel: 'whatsapp' })).filter(
                (t) => !t.deletedAt,
              ),
            )
          : [];
      const mappings = row.channel === 'whatsapp' ? await tx.whatsapp.list() : [];
      return {
        row,
        attempts,
        deadline: sendDeadline(now),
        template: templates[0] ?? null,
        whatsappRow: whatsappRows[0] ?? null,
        mappings,
      };
    });
    if (!claimed) return { status: 'skipped' };
    if ('held' in claimed && claimed.held) {
      this.d.monitor.count(QUIET_HOURS_HELD_METRIC, { tenantId, channel: claimed.channel as string });
      return { status: 'held', notBefore: claimed.held };
    }
    if ('cancelled' in claimed) {
      // R25 m7: counted under the message's real channel.
      this.d.monitor.count('notification_message', { tenantId, channel: claimed.channel, status: 'cancelled' });
      return { status: 'cancelled', reason: claimed.cancelled as MessageCancelReason };
    }
    const { row, attempts, deadline } = claimed;

    // ---- outside any transaction: the BR-COM-03 re-check of a dues reminder (I7 slice 6) ----
    const dues = row.templateKey === DUES_REMINDER_TEMPLATE_KEY ? await this.duesDecision(tenantId, row) : null;
    if (dues?.kind === 'cancel') return this.cancelClaimed(row, attempts, dues.reason, scope);

    // ---- outside any transaction: contact, facts, render, provider ----
    const prepared: Prepared =
      dues?.kind === 'unavailable'
        ? { kind: 'send', masked: null, send: async () => invoiceUnavailable }
        : await this.prepare(tenantId, row, claimed);
    const result: SendAttemptResult =
      prepared.kind === 'send'
        ? await prepared.send(deadline).catch((e: unknown): SendAttemptResult => ({
            ok: false,
            failure: 'transient',
            code: e instanceof Error && /timeout/i.test(e.message) ? 'timeout' : 'adapter_error',
          }))
        : { ok: false, failure: 'permanent', code: prepared.code };
    if (prepared.kind === 'fail' && prepared.alert)
      this.d.monitor.alert(prepared.alert, { tenantId, messageId, templateKey: row.templateKey });
    const limit = result.ok ? await this.d.plans.monthlyNotificationLimit(tenantId) : null;
    const after = this.d.clock.now();
    const alertId = this.d.ids.next();
    const jitter = this.d.jitter();

    // ---- transaction 2: the outcome; metering is its last statement ----
    const outcome = await this.d.uow.run(
      scope,
      async (tx): Promise<{ outcome: DispatchOutcome; metering: MeteringOutcome | null; reported?: boolean }> => {
        const current = await tx.messages.lock(row.id);
        if (!current || current.status !== 'queued' || current.attempts !== attempts)
          return { outcome: { status: 'superseded' }, metering: null };
        if (result.ok) {
          const moved = await move(tx, row.id, 'queued', 'sent', {
            providerMessageId: result.providerMessageId,
            maskedDestination: prepared.masked,
            failureCode: null,
          });
          if (!moved) return { outcome: { status: 'superseded' }, metering: null };
          await tx.messages.appendEvent({
            id: this.d.ids.next(),
            messageId: row.id,
            fromStatus: 'queued',
            toStatus: 'sent',
            code: null,
            at: after,
          });
          // I7 slice 4 (ADR-0018 "Webhooks"): the callbacks that came before `sent` (waiting, or unmatched for the provider id
          // recorded now) are applied right after it, as sent -> delivered and so on; metering stays the last statement.
          await applyWaitingCallbacks(tx, this.d, row, result.providerMessageId, after);
          const metering = await meterAcceptedSend(tx, { tenantId, channel: row.channel, at: after }, limit, alertId);
          return { outcome: { status: 'sent', providerMessageId: result.providerMessageId }, metering };
        }
        const next = afterFailedAttempt({ attempts, failure: result.failure, code: result.code, now: after, jitter });
        if (next.kind === 'retry') {
          await tx.messages.scheduleRetry(row.id, next.notBefore, next.code);
          return { outcome: { status: 'retry', notBefore: next.notBefore, code: next.code }, metering: null };
        }
        const failed = await move(tx, row.id, 'queued', 'failed', {
          failureCode: next.code,
          maskedDestination: prepared.masked,
        });
        if (!failed) return { outcome: { status: 'superseded' }, metering: null };
        await tx.messages.appendEvent({
          id: this.d.ids.next(),
          messageId: row.id,
          fromStatus: 'queued',
          toStatus: 'failed',
          code: next.code,
          at: after,
        });
        // R30 / OQ-379: failed is terminal; the callbacks that waited are closed here (alerted after commit when one reported it).
        const reported = await closeWaitingCallbacks(tx, row.id, after);
        return { outcome: { status: 'failed', code: next.code }, metering: null, reported };
      },
    );
    // NFR-13: counters by channel and status; the plan-limit ops alert only after the marker's transaction committed.
    this.d.monitor.count('notification_message', { tenantId, channel: row.channel, status: outcome.outcome.status });
    // R25 M3: an accepted send whose answer carried no usable provider id is kept (never retried) and alerted.
    if (outcome.outcome.status === 'sent' && outcome.outcome.providerMessageId === null)
      this.d.monitor.alert('provider_response_unparsed', { tenantId, messageId, channel: row.channel });
    if (outcome.reported)
      this.d.monitor.alert(MESSAGE_FAILED_BUT_REPORTED_ALERT, { tenantId, messageId, channel: row.channel });
    if (outcome.metering?.alerted)
      this.d.monitor.alert('notification_plan_limit_reached', { tenantId, usageMonth: usageMonth(after) });
    return outcome.outcome;
  }

  /**
   * BR-COM-03 (I7 slice 6, I7.md "Dues reminders"): the decision of a dues reminder at send time, from the invoice's settlement
   * state read now through Receivables' published `InvoiceReminderStatus.forInvoices` (its own transaction; none of ours is open).
   * No query bound, no invoice id or no answer: `unavailable` (a transient failure, retried; never sent or cancelled on a guess).
   */
  private async duesDecision(tenantId: string, row: MessageRow): Promise<DuesReminderSendDecision> {
    const invoiceId = row.data.invoiceId;
    if (!this.d.invoiceStatus || !row.propertyId || !isUuid(invoiceId)) return { kind: 'unavailable' };
    const states = await this.d.invoiceStatus.forInvoices(tenantId, row.propertyId, [invoiceId as string]).catch(() => {
      // R44 m2: never silent; the attempt is still retried (invoice_unavailable).
      this.d.monitor.count('invoice_status_unavailable', { tenantId, stage: 'dispatch' });
      return [] as const;
    });
    return duesReminderSendDecision(states.find((s) => s.invoiceId === invoiceId)?.state ?? null);
  }

  /**
   * BR-COM-03: a claimed dues reminder whose invoice is settled is moved `queued -> cancelled` (`invoice_settled`) in its own
   * transaction, only while our attempt still holds it; no provider is called. Superseded when another dispatcher took it over.
   */
  private async cancelClaimed(
    row: MessageRow,
    attempts: number,
    reason: MessageCancelReason,
    scope: { readonly tenantId: string; readonly propertyId: string | null; readonly userId: null },
  ): Promise<DispatchOutcome> {
    const at = this.d.clock.now();
    const done = await this.d.uow.run(scope, async (tx) => {
      const current = await tx.messages.lock(row.id);
      if (!current || current.status !== 'queued' || current.attempts !== attempts) return false;
      if (!(await move(tx, row.id, 'queued', 'cancelled', { failureCode: reason }))) return false;
      await tx.messages.appendEvent({
        id: this.d.ids.next(),
        messageId: row.id,
        fromStatus: 'queued',
        toStatus: 'cancelled',
        code: reason,
        at,
      });
      return true;
    });
    if (!done) return { status: 'superseded' };
    this.d.monitor.count('notification_message', {
      tenantId: scope.tenantId,
      channel: row.channel,
      status: 'cancelled',
    });
    return { status: 'cancelled', reason };
  }

  /**
   * ADR-0018: the sweep of one tenant: every claimable message whose retry is due, or that was queued earlier than
   * STRANDED_AFTER_MS and never claimed (its queued event lost), is dispatched. A message leased by a live dispatcher is skipped.
   */
  async sweep(tenantId: string, opts: { readonly limit?: number } = {}): Promise<{ readonly dispatched: number }> {
    const now = this.d.clock.now();
    // I7 slice 8 (COM-09, OQ-452): held messages are released (due now) when the flag is off for the tenant, or the quiet hours
    // of their property are not enabled any more; the due read below then dispatches them. Dispatch re-checks every claim.
    // R54: each freed message gets its own dispatch now (message.rescheduled.v1), so a large release never waits on SWEEP_BATCH.
    // R56: a flag read that fails is counted and only this tick's release is skipped; the due read below still runs.
    if (this.d.quietHoursFlag) {
      let on: boolean | null;
      try {
        on = await this.d.quietHoursFlag.isOn(tenantId);
      } catch {
        this.d.monitor.count(QUIET_HOURS_FLAG_UNAVAILABLE, { tenantId, stage: 'sweep' });
        on = null;
      }
      if (on !== null) {
        const which = on ? ({ kind: 'not_enabled' } as const) : ({ kind: 'all' } as const);
        const released = await this.d.uow.run({ tenantId, propertyId: null, userId: null }, async (tx) => {
          if (!tx.quietHolds) return 0;
          const moved = await tx.quietHolds.move(now, which, null);
          await scheduleMoved(tx.outbox, tenantId, moved);
          return moved.length;
        });
        if (released > 0)
          this.d.monitor.count(QUIET_HOURS_RELEASED_METRIC, { tenantId, reason: on ? 'not_enabled' : 'flag_off' });
      }
    }
    const due = await this.d.uow.run({ tenantId, propertyId: null, userId: null }, (tx) =>
      tx.messages.claimableIds(now, new Date(now.getTime() - STRANDED_AFTER_MS), opts.limit ?? SWEEP_BATCH),
    );
    let dispatched = 0;
    for (const m of due) {
      const r = await this.dispatch({ tenantId, propertyId: m.propertyId, messageId: m.id });
      if (r.status !== 'skipped' && r.status !== 'held') dispatched += 1;
    }
    return { dispatched };
  }

  /**
   * R57 (COM-09; ADR-0018 Amendment G1): Tenancy reported a change of the property (`tenancy.property.updated.v1`, its timezone
   * among others). With the flag on, the property's holds are moved to the end of the window in the zone the property has now
   * (Tenancy's published facts), or released when the window no longer covers now, so a hold computed in the old zone is never
   * late (east) nor early (west). Deduplicated on the inbox; only holds whose end changes are written and rescheduled. With the
   * flag off nothing is done (the sweep releases flag-off holds); without facts for the property nothing is moved (counted).
   */
  async propertyChanged(input: {
    readonly eventId: string;
    readonly tenantId: string;
    readonly propertyId: string;
  }): Promise<{ readonly moved: number }> {
    const { eventId, tenantId, propertyId } = input;
    const on = await quietHoursOn(this.d.quietHoursFlag, tenantId, { monitor: this.d.monitor, stage: 'zone' });
    if (!on) return { moved: 0 };
    const facts = await this.d.properties.facts(tenantId, [propertyId]);
    const property = facts.find((p) => p.id === propertyId) ?? null;
    const now = this.d.clock.now();
    return this.d.uow.run({ tenantId, propertyId, userId: null }, async (tx) => {
      if (await tx.inbox.seen(QUIET_HOURS_ZONE_CONSUMER, eventId)) return { moved: 0 };
      let moved: readonly MovedHold[] = [];
      if (tx.quietHolds && property) {
        const setting = (await tx.channelSettings.get({ forShare: true }))?.quietHours;
        const zone = setting?.enabled ? quietZoneOf(property.timezone, this.d.monitor, tenantId, 'zone') : null;
        const until =
          setting && zone ? quietWindowEnd(now, { start: setting.start, end: setting.end, timeZone: zone }) : null;
        moved = await tx.quietHolds.move(now, { kind: 'property', propertyId }, until);
        await scheduleMoved(tx.outbox, tenantId, moved);
      } else if (!property) this.d.monitor.count(QUIET_HOURS_PROPERTY_MISSING, { tenantId, stage: 'zone' });
      await tx.inbox.record(QUIET_HOURS_ZONE_CONSUMER, eventId, tenantId);
      return { moved: moved.length };
    });
  }

  private async prepare(
    tenantId: string,
    row: MessageRow,
    claimed: {
      readonly template: {
        templateKey: string;
        channel: 'email' | 'in_app' | 'whatsapp' | 'sms' | 'push';
        subject: string | null;
        body: string | null;
      } | null;
      readonly whatsappRow: { whatsappTemplateId: string | null } | null;
      readonly mappings: readonly StoredWhatsAppMapping[];
      /** The attempt this send is (1-based); OQ-394 sends link-only on the last. */
      readonly attempts?: number;
    },
  ): Promise<Prepared> {
    const attempt = claimed.attempts ?? 1;
    const entry = catalogueEntry(row.templateKey);
    if (!entry) return { kind: 'fail', code: 'unknown_template', masked: null };
    const [resolved] = await resolveNotices({ ...this.d, userContacts: this.d.userContacts }, tenantId, [
      {
        propertyId: row.propertyId,
        recipient: { kind: row.recipientKind, id: row.recipientId },
        unitId: row.unitId,
        data: row.data,
      },
    ]);
    if (!resolved) return { kind: 'fail', code: 'no_contact', masked: null };
    const values = noticeMergeValues(row.data, resolved.facts, row.templateKey);
    const ctx = { timeZone: resolved.timeZone };
    if (row.channel === 'email') {
      const to = resolved.contact.email;
      if (!to) return { kind: 'fail', code: 'no_contact', masked: null };
      const masked = maskEmail(to);
      if (!claimed.template) return { kind: 'fail', code: 'template_missing', masked };
      const r = renderTemplate(entry, claimed.template, values, ctx);
      if (!r.ok) return { kind: 'fail', code: r.error.code.toLowerCase(), masked, alert: 'notification_render_failed' };
      if (r.value.channel !== 'email') return { kind: 'fail', code: 'template_missing', masked };
      const rendered = r.value;
      // OQ-322: a receipt notice attaches the rendered PDF, read through Receivables' published query by UUID now (never
      // stored here). Not rendered yet: a transient failure, retried under BR-COM-04.
      const ref = row.propertyId ? receiptAttachmentOf(row.templateKey, row.channel, row.data) : null;
      let attachments: EmailAttachment[] | undefined;
      if (ref && row.propertyId && this.d.receiptAttachments) {
        const receiptVersion = receiptVersionOf(row.data);
        const answer = await this.d.receiptAttachments
          .receiptPdf(tenantId, row.propertyId, ref, ...(receiptVersion !== null ? [{ receiptVersion }] : []))
          .catch(() => null);
        const decision = receiptAttachmentDecision(answer, attempt, MAX_SEND_ATTEMPTS);
        if (decision.kind === 'retry') return { kind: 'send', masked, send: async () => attachmentUnavailable };
        if (decision.kind === 'link_only')
          this.d.monitor.count('receipt_attachment_link_only', { reason: decision.reason });
        else
          attachments = [
            { fileName: RECEIPT_ATTACHMENT_FILE_NAME, contentType: 'application/pdf', content: decision.content },
          ];
      }
      return {
        kind: 'send',
        masked,
        send: (deadline) =>
          this.d.email.send({
            deadline,
            clientReference: row.id,
            to,
            subject: rendered.subject,
            text: rendered.text,
            html: rendered.html,
            ...(attachments ? { attachments } : {}),
          }),
      };
    }
    if (row.channel === 'whatsapp') {
      const to = resolved.contact.mobile;
      if (!to) return { kind: 'fail', code: 'no_contact', masked: null };
      const masked = maskPhone(to);
      const ofKey = claimed.mappings.filter((m) => m.templateKey === row.templateKey);
      const named = claimed.whatsappRow?.whatsappTemplateId
        ? ofKey.find((m) => m.id === claimed.whatsappRow?.whatsappTemplateId)
        : (ofKey.find((m) => whatsAppSkipReason(m) === null) ?? ofKey[0]);
      // OQ-388 (R32): an approved `_v<n+1>` mapping of the same key and language supersedes the named one (v1 until then).
      const chosen = named ? supersedingWhatsAppMapping(named, ofKey) : named;
      // OQ-334: only an approved mapping is ever used; anything else fails `template_not_approved` and is alerted.
      if (!chosen || whatsAppSkipReason(chosen))
        return { kind: 'fail', code: 'template_not_approved', masked, alert: 'whatsapp_template_not_approved' };
      const r = renderWhatsApp(entry, chosen, values, ctx);
      if (!r.ok) return { kind: 'fail', code: r.error.code.toLowerCase(), masked, alert: 'notification_render_failed' };
      const rendered = r.value;
      return {
        kind: 'send',
        masked,
        send: (deadline) =>
          this.d.whatsapp.send({
            deadline,
            clientReference: row.id,
            to,
            providerTemplateName: rendered.providerTemplateName,
            language: rendered.language,
            variables: rendered.variables,
          }),
      };
    }
    return { kind: 'fail', code: 'unsupported_channel', masked: null };
  }
}
