import type { NotificationRequest } from '@propsquare/application-kernel';
import { approverRolesFor, type ApprovalKind } from '@propsquare/domain-receivables';
import type { Clock, Permission } from '@propsquare/shared-kernel';
import {
  CHEQUE_BOUNCED,
  INVOICE_RUN_AWAITING_APPROVAL,
  INVOICE_RUN_FAILED,
  INVOICE_RUN_POSTED,
  PAYMENT_CONFIRMATION_REQUESTED,
  PAYMENT_FAILED,
  PAYMENT_REVERSAL_REQUESTED,
  PAYMENT_REVERSED,
} from './events';
import type { BillingParties, ReceivablesTx, ReceivablesUnitOfWork } from './ports';

/** ADR-0006: the inbox consumer of the receivables notices completed in I7 slice 5 (stable: part of the dedupe key). */
export const RECEIVABLES_CATALOGUE_NOTIFIER_CONSUMER = 'receivables.catalogue-notifier';
/** OQ-91: the permission of the invoice run routes (preview, approve, post); its holders hear of the run events. */
export const RUN_NOTICE_PERMISSION: Permission = 'invoice:create';
/** BR-PAY-06 / BR-PAY-07 (OQ-332): the permission of the confirm route; the domain then checks the approval kind by role. */
export const CONFIRMATION_NOTICE_PERMISSION: Permission = 'payment:update';
/** PAY-07 (OQ-332): the permissions a reversal decision is entered with (the property manager's and the tenant admin's). */
export const REVERSAL_NOTICE_PERMISSIONS: readonly Permission[] = [
  'payment.reversal:approve',
  'payment.reversal:update',
];

export type CatalogueNotifyOutcome = 'sent' | 'duplicate' | 'no_recipient';
export type RunNoticeKind = 'awaiting_approval' | 'posted' | 'failed';

export interface CatalogueEventInput<P> {
  readonly eventId: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly payload: P;
}

const RUN_TEMPLATES: Readonly<Record<RunNoticeKind, string>> = {
  awaiting_approval: 'staff.invoice_run.awaiting_approval',
  posted: 'staff.invoice_run.posted',
  failed: 'staff.invoice_run.failed',
};

/**
 * I7 slice 5 (COM-02, OQ-91, OQ-321, OQ-332; BR-PAY-06, BR-PAY-07, PAY-07): the receivables notices of the completed catalogue.
 * Payment failed goes to the user who opened the order; a bounced cheque and a reversed payment to the bill-to member of the
 * account (the member of a member account, else the unit's primary occupant now, OQ-145); the invoice run events and the two
 * staff requests to the staff holding the permission in the property (Communications expands the audience, OQ-332). The
 * published residency read happens before the transaction; the requests and the inbox row share one (OQ-342). Ids, dates, counts
 * and paise only (CLAUDE.md section 10).
 */
export class ReceivablesCatalogueNotifier {
  readonly consumer = RECEIVABLES_CATALOGUE_NOTIFIER_CONSUMER;

  static get eventTypes(): readonly string[] {
    return [
      PAYMENT_FAILED,
      CHEQUE_BOUNCED,
      PAYMENT_REVERSED,
      INVOICE_RUN_AWAITING_APPROVAL,
      INVOICE_RUN_POSTED,
      INVOICE_RUN_FAILED,
      PAYMENT_CONFIRMATION_REQUESTED,
      PAYMENT_REVERSAL_REQUESTED,
    ];
  }

  constructor(
    private readonly d: {
      readonly uow: ReceivablesUnitOfWork;
      readonly contacts: Pick<BillingParties, 'primaryOccupants'>;
      readonly clock: Clock;
    },
  ) {}

  /** COM-02: an online payment the gateway reported failed tells the user who opened the order. */
  handlePaymentFailed(
    input: CatalogueEventInput<{ paymentId: string; amountMinor: string; failedOn: string }>,
  ): Promise<CatalogueNotifyOutcome> {
    return this.once(input, async (tx) => {
      const payment = await tx.payments.get(input.payload.paymentId);
      if (!payment?.recordedBy) return [];
      return [
        this.request(input, { userId: payment.recordedBy }, 'receivables.payment.failed', {
          paymentId: input.payload.paymentId,
          amountMinor: input.payload.amountMinor,
          paymentDate: input.payload.failedOn,
        }),
      ];
    });
  }

  /** OQ-321: a bounced cheque tells the bill-to member of the account. */
  async handleChequeBounced(
    input: CatalogueEventInput<{ paymentId: string; accountId: string; amountMinor: string }>,
  ): Promise<CatalogueNotifyOutcome> {
    return this.toBillTo(input, 'receivables.cheque.bounced');
  }

  /** OQ-321: a reversed payment tells the bill-to member of the account. */
  async handlePaymentReversed(
    input: CatalogueEventInput<{ paymentId: string; accountId: string; amountMinor: string }>,
  ): Promise<CatalogueNotifyOutcome> {
    return this.toBillTo(input, 'receivables.payment.reversed');
  }

  /** OQ-91: an invoice run awaiting approval, posted or failed tells the staff holding the run permission. */
  handleRunEvent(kind: RunNoticeKind, input: CatalogueEventInput<{ runId: string }>): Promise<CatalogueNotifyOutcome> {
    return this.once(input, async (tx) => {
      const run = await tx.runs.get(input.payload.runId);
      if (!run) return [];
      const invoiceCount = kind === 'awaiting_approval' ? run.itemCount : run.postedCount;
      return [
        this.request(input, { staffPermission: RUN_NOTICE_PERMISSION }, RUN_TEMPLATES[kind], {
          runId: run.id,
          periodStartDate: run.periodStart ?? null,
          periodEndDate: run.periodEnd ?? null,
          // R32 M3: an ad-hoc run (no period) is labelled by its issue date.
          issueDate: run.issueDate ?? null,
          invoiceCount,
        }),
      ];
    });
  }

  /**
   * OQ-332 / OQ-393 (R35) / BR-PAY-06 / BR-PAY-07: a payment awaiting confirmation tells the staff who may give the approvals it
   * needs (approverRolesFor: back-dated → property manager or tenant admin; cash limit → accountant; both → each), never the
   * person who recorded it.
   */
  async handleConfirmationRequested(
    input: CatalogueEventInput<{
      paymentId: string;
      accountId: string;
      amountMinor: string;
      paymentDate: string;
      approvals: readonly ApprovalKind[];
    }>,
  ): Promise<CatalogueNotifyOutcome> {
    const party = await this.billTo(input, input.payload.accountId);
    return this.once(input, async (tx) => {
      const recorder = (await tx.payments.get(input.payload.paymentId))?.recordedBy ?? null;
      return [
        this.request(
          input,
          {
            staffPermission: CONFIRMATION_NOTICE_PERMISSION,
            staffRoles: approverRolesFor(input.payload.approvals),
            ...(recorder ? { exceptUserIds: [recorder] } : {}),
          },
          'staff.payment.confirmation_needed',
          {
            paymentId: input.payload.paymentId,
            amountMinor: input.payload.amountMinor,
            paymentDate: input.payload.paymentDate,
            payerMemberId: party.memberId,
          },
          party.unitId,
        ),
      ];
    });
  }

  /** OQ-332 / OQ-392 (R32 m1) / PAY-07: a reversal request tells the staff who may decide it, each person once. */
  async handleReversalRequested(
    input: CatalogueEventInput<{ paymentId: string; requestId: string; accountId: string; amountMinor: string }>,
  ): Promise<CatalogueNotifyOutcome> {
    const party = await this.billTo(input, input.payload.accountId);
    const [first, ...rest] = REVERSAL_NOTICE_PERMISSIONS as [Permission, ...Permission[]];
    return this.once(input, async () => [
      this.request(
        input,
        { staffPermission: first, alsoPermissions: rest },
        'staff.payment.reversal_requested',
        {
          paymentId: input.payload.paymentId,
          amountMinor: input.payload.amountMinor,
          payerMemberId: party.memberId,
        },
        party.unitId,
      ),
    ]);
  }

  private async toBillTo(
    input: CatalogueEventInput<{ paymentId: string; accountId: string; amountMinor: string }>,
    templateKey: string,
  ): Promise<CatalogueNotifyOutcome> {
    const party = await this.billTo(input, input.payload.accountId);
    return this.once(input, async () =>
      party.memberId
        ? [
            this.request(
              input,
              { memberId: party.memberId },
              templateKey,
              { paymentId: input.payload.paymentId, amountMinor: input.payload.amountMinor },
              party.unitId,
            ),
          ]
        : [],
    );
  }

  /** OQ-145: the account's member, else the unit's primary occupant now (residency's published read, before any transaction). */
  private async billTo(
    input: CatalogueEventInput<unknown>,
    accountId: string,
  ): Promise<{ memberId: string | null; unitId: string | null }> {
    const scope = { tenantId: input.tenantId, propertyId: input.propertyId, userId: null };
    const account = await this.d.uow.run(scope, (tx) => tx.accounts.get(accountId));
    if (!account) return { memberId: null, unitId: null };
    if (account.memberId) return { memberId: account.memberId, unitId: account.unitId ?? null };
    if (!account.unitId) return { memberId: null, unitId: null };
    const occupants = await this.d.contacts.primaryOccupants(
      input.tenantId,
      input.propertyId,
      [account.unitId],
      this.d.clock.now(),
    );
    return { memberId: occupants.find((o) => o.unitId === account.unitId)?.memberId ?? null, unitId: account.unitId };
  }

  private request(
    input: CatalogueEventInput<unknown>,
    recipient: NotificationRequest['recipient'],
    templateKey: string,
    data: NotificationRequest['data'],
    unitId: string | null = null,
  ): NotificationRequest {
    return {
      tenantId: input.tenantId,
      propertyId: input.propertyId,
      recipient,
      templateKey,
      data,
      idempotencyKey: input.eventId,
      ...(unitId ? { unitId } : {}),
    };
  }

  /** The inbox row and the requests in one transaction (OQ-342); a repeated delivery requests nothing more. */
  private once(
    input: CatalogueEventInput<unknown>,
    requests: (tx: ReceivablesTx) => Promise<NotificationRequest[]>,
  ): Promise<CatalogueNotifyOutcome> {
    const scope = { tenantId: input.tenantId, propertyId: input.propertyId, userId: null };
    return this.d.uow.run(scope, async (tx) => {
      if (await tx.inbox.seen(this.consumer, input.eventId)) return 'duplicate';
      const list = await requests(tx);
      for (const r of list) await tx.notifications.request(r);
      await tx.inbox.record(this.consumer, input.eventId, input.tenantId);
      return list.length > 0 ? 'sent' : 'no_recipient';
    });
  }
}
