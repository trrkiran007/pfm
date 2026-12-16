import type { NotificationRequest } from '@propsquare/application-kernel';
import { describe, expect, it } from 'vitest';
import {
  CONFIRMATION_NOTICE_PERMISSION,
  RECEIVABLES_CATALOGUE_NOTIFIER_CONSUMER,
  REVERSAL_NOTICE_PERMISSIONS,
  RUN_NOTICE_PERMISSION,
  ReceivablesCatalogueNotifier,
} from './catalogue-notifier';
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
import type { ReceivablesUnitOfWork } from './ports';

/**
 * I7 slice 5 (COM-02, OQ-91, OQ-321, OQ-332; BR-PAY-06, BR-PAY-07, PAY-07): the receivables notices of the completed catalogue.
 * Each consumer writes its notice requests through the unit of work with its inbox row (OQ-342): payment failed to the user who
 * opened the order, cheque bounced and payment reversed to the bill-to member of the account, the invoice run events and the
 * two staff requests to the staff holding the permission (identity expands the audience at intake, OQ-332). Ids, dates, counts
 * and paise only.
 */
const ID = (n: number) => `0195f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const TENANT = ID(1);
const PROPERTY = ID(2);
const PAYMENT = ID(3);
const ACCOUNT = ID(4);
const UNIT = ID(5);
const MEMBER = ID(6);
const OCCUPANT = ID(7);
const OPENER = ID(8);
const RUN = ID(9);
const REQUEST = ID(10);

function world(over: { account?: Record<string, unknown> | null; payment?: Record<string, unknown> | null } = {}) {
  const sent: NotificationRequest[] = [];
  const inbox = new Set<string>();
  const account = over.account === undefined ? { id: ACCOUNT, unitId: null, memberId: MEMBER } : over.account;
  const payment =
    over.payment === undefined
      ? { id: PAYMENT, accountId: ACCOUNT, recordedBy: OPENER, openedBy: 'consumer', amountMinor: 118000n }
      : over.payment;
  const uow = {
    run: async (_scope: unknown, fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        notifications: { request: async (r: NotificationRequest) => void sent.push(r) },
        inbox: {
          seen: async (c: string, id: string) => inbox.has(`${c}|${id}`),
          record: async (c: string, id: string) => void inbox.add(`${c}|${id}`),
        },
        payments: { get: async () => payment },
        accounts: { get: async () => account },
        runs: {
          get: async (id: string) =>
            id === RUN
              ? {
                  id: RUN,
                  periodStart: '2026-12-01',
                  periodEnd: '2026-12-31',
                  issueDate: '2026-12-01',
                  itemCount: 120,
                  postedCount: 118,
                }
              : null,
        },
      }),
  } as unknown as ReceivablesUnitOfWork;
  const n = new ReceivablesCatalogueNotifier({
    uow,
    contacts: {
      primaryOccupants: async (_t: string, _p: string, unitIds: readonly string[]) =>
        unitIds.map((unitId) => ({ unitId, memberId: OCCUPANT })),
    } as never,
    clock: { now: () => new Date('2026-12-13T04:30:00.000Z') },
  });
  return { n, sent, inbox };
}
const at = <P extends Record<string, unknown>>(payload: P, eventId = 'ev-1') => ({
  eventId,
  tenantId: TENANT,
  propertyId: PROPERTY,
  payload,
});

describe('COM-02 receivables catalogue notices', () => {
  it('COM-02: the consumer subscribes to the failed, bounced, reversed, run and staff-request events', () => {
    expect([...ReceivablesCatalogueNotifier.eventTypes].sort()).toEqual(
      [
        PAYMENT_FAILED,
        CHEQUE_BOUNCED,
        PAYMENT_REVERSED,
        INVOICE_RUN_AWAITING_APPROVAL,
        INVOICE_RUN_POSTED,
        INVOICE_RUN_FAILED,
        PAYMENT_CONFIRMATION_REQUESTED,
        PAYMENT_REVERSAL_REQUESTED,
      ].sort(),
    );
    expect(RECEIVABLES_CATALOGUE_NOTIFIER_CONSUMER).toBe('receivables.catalogue-notifier');
  });

  it('COM-02: payment.failed.v1 tells the user who opened the order, ids, date and paise only', async () => {
    const w = world();
    const out = await w.n.handlePaymentFailed(
      at({ paymentId: PAYMENT, accountId: ACCOUNT, amountMinor: '118000', failedOn: '2026-12-13' }),
    );
    expect(out).toBe('sent');
    expect(w.sent).toEqual([
      {
        tenantId: TENANT,
        propertyId: PROPERTY,
        recipient: { userId: OPENER },
        templateKey: 'receivables.payment.failed',
        data: { paymentId: PAYMENT, amountMinor: '118000', paymentDate: '2026-12-13' },
        idempotencyKey: 'ev-1',
      },
    ]);
  });

  it('COM-02: a failed payment with no recorded opener tells nobody (recorded once)', async () => {
    const w = world({ payment: { id: PAYMENT, accountId: ACCOUNT, recordedBy: null } });
    expect(
      await w.n.handlePaymentFailed(
        at({ paymentId: PAYMENT, accountId: ACCOUNT, amountMinor: '1', failedOn: '2026-12-13' }),
      ),
    ).toBe('no_recipient');
    expect(w.sent).toEqual([]);
    expect(w.inbox.size).toBe(1);
  });

  it('OQ-321: cheque.bounced.v1 tells the bill-to member of a member account', async () => {
    const w = world();
    await w.n.handleChequeBounced(
      at({ paymentId: PAYMENT, accountId: ACCOUNT, amountMinor: '250000', bouncedOn: '2026-12-12' }),
    );
    expect(w.sent).toEqual([
      expect.objectContaining({
        recipient: { memberId: MEMBER },
        templateKey: 'receivables.cheque.bounced',
        data: { paymentId: PAYMENT, amountMinor: '250000' },
        idempotencyKey: 'ev-1',
      }),
    ]);
  });

  it('OQ-321: payment.reversed.v1 on a unit account tells its primary occupant (the billing contact), with the unit', async () => {
    const w = world({ account: { id: ACCOUNT, unitId: UNIT, memberId: null } });
    await w.n.handlePaymentReversed(
      at({ paymentId: PAYMENT, accountId: ACCOUNT, amountMinor: '118000', reversedOn: '2026-12-13' }),
    );
    expect(w.sent).toEqual([
      expect.objectContaining({
        recipient: { memberId: OCCUPANT },
        templateKey: 'receivables.payment.reversed',
        unitId: UNIT,
        data: { paymentId: PAYMENT, amountMinor: '118000' },
      }),
    ]);
  });

  it('OQ-91: the run events go to the staff holding the run permission, with the period and the invoice count', async () => {
    const w = world();
    await w.n.handleRunEvent('awaiting_approval', at({ runId: RUN }, 'ev-a'));
    await w.n.handleRunEvent('posted', at({ runId: RUN }, 'ev-p'));
    await w.n.handleRunEvent('failed', at({ runId: RUN }, 'ev-f'));
    expect(w.sent.map((r) => [r.templateKey, r.recipient, r.data, r.idempotencyKey])).toEqual([
      [
        'staff.invoice_run.awaiting_approval',
        { staffPermission: RUN_NOTICE_PERMISSION },
        {
          runId: RUN,
          periodStartDate: '2026-12-01',
          periodEndDate: '2026-12-31',
          issueDate: '2026-12-01',
          invoiceCount: 120,
        },
        'ev-a',
      ],
      [
        'staff.invoice_run.posted',
        { staffPermission: RUN_NOTICE_PERMISSION },
        {
          runId: RUN,
          periodStartDate: '2026-12-01',
          periodEndDate: '2026-12-31',
          issueDate: '2026-12-01',
          invoiceCount: 118,
        },
        'ev-p',
      ],
      [
        'staff.invoice_run.failed',
        { staffPermission: RUN_NOTICE_PERMISSION },
        {
          runId: RUN,
          periodStartDate: '2026-12-01',
          periodEndDate: '2026-12-31',
          issueDate: '2026-12-01',
          invoiceCount: 118,
        },
        'ev-f',
      ],
    ]);
    expect(RUN_NOTICE_PERMISSION).toBe('invoice:create');
  });

  // A15 (R35 / OQ-393): the audience follows the approval asked for, and the recorder is left out.
  it('OQ-332 / OQ-393 / BR-PAY-06 / BR-PAY-07: a payment awaiting confirmation goes to the staff who may confirm it, naming the payer', async () => {
    const w = world({ account: { id: ACCOUNT, unitId: UNIT, memberId: null } });
    await w.n.handleConfirmationRequested(
      at({
        paymentId: PAYMENT,
        accountId: ACCOUNT,
        amountMinor: '600000',
        paymentDate: '2026-12-01',
        approvals: ['backdate'],
      }),
    );
    expect(w.sent).toEqual([
      expect.objectContaining({
        recipient: {
          staffPermission: CONFIRMATION_NOTICE_PERMISSION,
          staffRoles: ['PROPERTY_MANAGER', 'TENANT_ADMIN'],
          exceptUserIds: [OPENER],
        },
        templateKey: 'staff.payment.confirmation_needed',
        unitId: UNIT,
        data: { paymentId: PAYMENT, amountMinor: '600000', paymentDate: '2026-12-01', payerMemberId: OCCUPANT },
      }),
    ]);
    expect(CONFIRMATION_NOTICE_PERMISSION).toBe('payment:update');
  });

  // A15 (R32 m1 / OQ-392): one request whose audience is any of the decision permissions, so each person is told once.
  it('OQ-332 / OQ-392 / PAY-07: a reversal request goes to the staff who may decide it (approve or update), each person once', async () => {
    const w = world();
    await w.n.handleReversalRequested(
      at({ paymentId: PAYMENT, requestId: REQUEST, accountId: ACCOUNT, amountMinor: '118000' }),
    );
    expect(w.sent.map((r) => [r.recipient, r.idempotencyKey, r.templateKey])).toEqual([
      [
        { staffPermission: 'payment.reversal:approve', alsoPermissions: ['payment.reversal:update'] },
        'ev-1',
        'staff.payment.reversal_requested',
      ],
    ]);
    expect(w.sent[0]?.data).toEqual({ paymentId: PAYMENT, amountMinor: '118000', payerMemberId: MEMBER });
    expect([...REVERSAL_NOTICE_PERMISSIONS]).toEqual(['payment.reversal:approve', 'payment.reversal:update']);
  });

  it('ADR-0006: a repeated delivery requests nothing more', async () => {
    const w = world();
    const input = at({ paymentId: PAYMENT, accountId: ACCOUNT, amountMinor: '1', bouncedOn: '2026-12-12' }, 'ev-9');
    expect(await w.n.handleChequeBounced(input)).toBe('sent');
    expect(await w.n.handleChequeBounced(input)).toBe('duplicate');
    expect(w.sent).toHaveLength(1);
  });
});

// ---- contract-tester additions (I7 slice 5 mutation review) ----
describe('OQ-145 / OQ-321 bill-to resolution (mutation review)', () => {
  function bare(account: Record<string, unknown> | null, occupants: { unitId: string; memberId: string }[]) {
    const sent: NotificationRequest[] = [];
    const inbox = new Set<string>();
    const asked: string[][] = [];
    const uow = {
      run: async (_scope: unknown, fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          notifications: { request: async (r: NotificationRequest) => void sent.push(r) },
          inbox: {
            seen: async (c: string, id: string) => inbox.has(`${c}|${id}`),
            record: async (c: string, id: string) => void inbox.add(`${c}|${id}`),
          },
          accounts: { get: async () => account },
        }),
    } as unknown as ReceivablesUnitOfWork;
    const n = new ReceivablesCatalogueNotifier({
      uow,
      contacts: {
        primaryOccupants: async (_t: string, _p: string, unitIds: readonly string[]) => {
          asked.push([...unitIds]);
          return occupants;
        },
      } as never,
      clock: { now: () => new Date('2026-12-13T04:30:00.000Z') },
    });
    return { n, sent, inbox, asked };
  }
  const bounced = at(
    { paymentId: PAYMENT, accountId: ACCOUNT, amountMinor: '250000', bouncedOn: '2026-12-12' },
    'ev-b',
  );

  it('OQ-145: an account with neither a member nor a unit has no bill-to member: nobody is told, recorded once (C15)', async () => {
    const w = bare({ id: ACCOUNT, unitId: null, memberId: null }, [{ unitId: UNIT, memberId: OCCUPANT }]);
    expect(await w.n.handleChequeBounced(bounced)).toBe('no_recipient');
    expect(w.sent).toEqual([]);
    expect(w.asked).toEqual([]);
    expect(w.inbox.size).toBe(1);
  });

  it('OQ-145: a unit account whose unit has no primary occupant now tells nobody (never a request without a member) (C17)', async () => {
    const w = bare({ id: ACCOUNT, unitId: UNIT, memberId: null }, []);
    expect(await w.n.handleChequeBounced(bounced)).toBe('no_recipient');
    expect(w.sent).toEqual([]);
  });

  it('OQ-321: a member account on a unit keeps the unit on the notice (unit code shown) (C07)', async () => {
    const w = bare({ id: ACCOUNT, unitId: UNIT, memberId: MEMBER }, []);
    await w.n.handleChequeBounced(bounced);
    expect(w.sent).toEqual([expect.objectContaining({ recipient: { memberId: MEMBER }, unitId: UNIT })]);
    expect(w.asked).toEqual([]);
  });
});

describe('OQ-393 (R35) the confirmation audience follows the approval kind', () => {
  const ask = async (approvals: ('cash_limit' | 'backdate')[], payment?: Record<string, unknown> | null) => {
    const w = world(payment === undefined ? {} : { payment });
    await w.n.handleConfirmationRequested(
      at({ paymentId: PAYMENT, accountId: ACCOUNT, amountMinor: '600000', paymentDate: '2026-12-01', approvals }),
    );
    return w.sent.map((r) => r.recipient);
  };
  it('OQ-393: cash limit → the accountant; both → each approver role; the recorder is never told', async () => {
    expect(await ask(['cash_limit'])).toEqual([
      { staffPermission: 'payment:update', staffRoles: ['ACCOUNTANT'], exceptUserIds: [OPENER] },
    ]);
    expect(await ask(['cash_limit', 'backdate'])).toEqual([
      {
        staffPermission: 'payment:update',
        staffRoles: ['ACCOUNTANT', 'PROPERTY_MANAGER', 'TENANT_ADMIN'],
        exceptUserIds: [OPENER],
      },
    ]);
  });
  it('OQ-393: a payment without a recorded recorder leaves nobody out', async () => {
    expect(await ask(['backdate'], { id: PAYMENT, accountId: ACCOUNT, recordedBy: null })).toEqual([
      { staffPermission: 'payment:update', staffRoles: ['PROPERTY_MANAGER', 'TENANT_ADMIN'] },
    ]);
  });
});

describe('M3 (R32) an ad-hoc run names its issue date', () => {
  it('OQ-91: the run notices carry the issue date, so a run without a period is labelled by it', async () => {
    const sent: NotificationRequest[] = [];
    const uow = {
      run: async (_scope: unknown, fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          notifications: { request: async (r: NotificationRequest) => void sent.push(r) },
          inbox: { seen: async () => false, record: async () => undefined },
          runs: {
            get: async () => ({
              id: RUN,
              periodStart: null,
              periodEnd: null,
              issueDate: '2026-12-13',
              itemCount: 2,
              postedCount: 2,
            }),
          },
        }),
    } as unknown as ReceivablesUnitOfWork;
    const n = new ReceivablesCatalogueNotifier({
      uow,
      contacts: { primaryOccupants: async () => [] } as never,
      clock: { now: () => new Date('2026-12-13T04:30:00.000Z') },
    });
    await n.handleRunEvent('posted', at({ runId: RUN }, 'ev-adhoc'));
    expect(sent[0]?.data).toEqual({
      runId: RUN,
      periodStartDate: null,
      periodEndDate: null,
      issueDate: '2026-12-13',
      invoiceCount: 2,
    });
  });
});
