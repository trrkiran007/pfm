import { BOOKING_STAFF_NOTIFIER_CONSUMER, BookingEvents, BookingStaffNotifier } from '@propsquare/application-bookings';
import {
  RECEIVABLES_CATALOGUE_NOTIFIER_CONSUMER,
  ReceivablesCatalogueNotifier,
} from '@propsquare/application-receivables';
import type { EventEnvelope } from '@propsquare/contracts';
import { describe, expect, it } from 'vitest';
import { bookingStaffHandlers } from '../bookings/staff-notifier-handlers';
import { buildDispatcher, type WorkerDeps } from '../composition/build';
import { receivablesCatalogueHandlers } from './catalogue-notifier-handlers';
import { createHmac } from 'node:crypto';
import { destinationHmacKey } from '../composition/build';

/**
 * I7 slice 5 (COM-02, OQ-91, OQ-261, OQ-321, OQ-332; ADR-0006, BR-COM-04): the worker routes the eight receivables events of the
 * completed catalogue to the receivables catalogue notifier and the two bookings events to the bookings staff notifier. Each
 * payload is parsed with its contract schema (leniently, OQ-128) before the use case sees it; a malformed one throws so the queue
 * retries and dead-letters it. Registered when the composition asks for the catalogue notices (production always does).
 */
const ID = '01936f00-0000-7000-8000-000000000001';
const T = '01936f00-0000-7000-8000-0000000000a1';
const P = '01936f00-0000-7000-8000-0000000000b1';
const DAY = '2026-12-13';
const env = (type: string, payload: Record<string, unknown>, propertyId: string | null = P): EventEnvelope => ({
  id: '01936f00-0000-7000-8000-0000000000e1',
  type,
  occurredAt: '2026-12-13T04:30:00.000Z',
  tenantId: T,
  propertyId,
  aggregateId: ID,
  payload,
  traceparent: null,
});
const PAYLOADS: Record<string, Record<string, unknown>> = {
  'receivables.payment.failed.v1': {
    paymentId: ID,
    accountId: ID,
    collectingEntityId: ID,
    channel: 'online',
    amountMinor: '118000',
    failedOn: DAY,
  },
  'receivables.cheque.bounced.v1': {
    paymentId: ID,
    accountId: ID,
    collectingEntityId: ID,
    bouncedOn: DAY,
    amountMinor: '118000',
    moneyReversed: true,
    reversedMinor: '118000',
    advanceReversedMinor: '0',
    invoices: [{ invoiceId: ID, amountMinor: '118000', state: 'posted' }],
    receiptId: ID,
    bounceChargeInvoiceId: null,
    creditReversedMinor: '0',
    creditInvoices: [],
  },
  'receivables.payment.reversed.v1': {
    paymentId: ID,
    accountId: ID,
    collectingEntityId: ID,
    channel: 'offline',
    mode: 'cash',
    requestId: ID,
    reversedOn: DAY,
    amountMinor: '118000',
    reversedMinor: '118000',
    advanceReversedMinor: '0',
    invoices: [],
    creditReversedMinor: '0',
    creditInvoices: [],
    receiptId: ID,
    receiptVersion: 2,
    paymentVersion: 2,
  },
  'receivables.invoice-run.awaiting-approval.v1': { runId: ID, kind: 'recurring', periodStart: DAY, periodEnd: DAY },
  'receivables.invoice-run.posted.v1': {
    runId: ID,
    kind: 'recurring',
    periodStart: DAY,
    periodEnd: DAY,
    issueDate: DAY,
    dueDate: DAY,
    postedCount: '1',
    skippedCount: '0',
    exceptionCount: '0',
    totalMinor: '118000',
  },
  'receivables.invoice-run.failed.v1': { runId: ID, kind: 'recurring', failureCode: 'run_failed' },
  'receivables.payment.confirmation-requested.v1': {
    paymentId: ID,
    accountId: ID,
    mode: 'cash',
    amountMinor: '118000',
    paymentDate: DAY,
    approvals: ['backdate'],
  },
  'receivables.payment.reversal-requested.v1': { paymentId: ID, requestId: ID, accountId: ID, amountMinor: '118000' },
};

function recordingNotifier() {
  const calls: [string, unknown][] = [];
  const rec =
    (name: string) =>
    async (...args: unknown[]) => {
      calls.push([name, args.length === 1 ? args[0] : args]);
      return 'sent' as const;
    };
  return {
    calls,
    notifier: {
      handlePaymentFailed: rec('failed'),
      handleChequeBounced: rec('bounced'),
      handlePaymentReversed: rec('reversed'),
      handleRunEvent: rec('run'),
      handleConfirmationRequested: rec('confirmation'),
      handleReversalRequested: rec('reversal'),
    } as unknown as ReceivablesCatalogueNotifier,
  };
}

describe('OQ-332 / OQ-91 / OQ-321 the receivables catalogue notifier handlers', () => {
  it('ADR-0006: one handler per event type of the notifier, all on its consumer', () => {
    const handlers = receivablesCatalogueHandlers(recordingNotifier().notifier);
    expect(handlers.map((h) => h.eventType)).toEqual([...ReceivablesCatalogueNotifier.eventTypes]);
    expect(new Set(handlers.map((h) => h.consumer))).toEqual(new Set([RECEIVABLES_CATALOGUE_NOTIFIER_CONSUMER]));
    expect(Object.keys(PAYLOADS).sort()).toEqual([...ReceivablesCatalogueNotifier.eventTypes].sort());
  });

  it('OQ-332: each payload is parsed and forwarded with the event id, tenant and property (ids and paise only)', async () => {
    const { notifier, calls } = recordingNotifier();
    for (const h of receivablesCatalogueHandlers(notifier)) await h.handle(env(h.eventType, PAYLOADS[h.eventType]!));
    const base = { eventId: '01936f00-0000-7000-8000-0000000000e1', tenantId: T, propertyId: P };
    expect(calls).toEqual([
      ['failed', { ...base, payload: { paymentId: ID, amountMinor: '118000', failedOn: DAY } }],
      ['bounced', { ...base, payload: { paymentId: ID, accountId: ID, amountMinor: '118000' } }],
      ['reversed', { ...base, payload: { paymentId: ID, accountId: ID, amountMinor: '118000' } }],
      ['run', ['awaiting_approval', { ...base, payload: { runId: ID } }]],
      ['run', ['posted', { ...base, payload: { runId: ID } }]],
      ['run', ['failed', { ...base, payload: { runId: ID } }]],
      // A15 (R35 / OQ-393): the confirmation route forwards the approvals the payment needs (its audience follows them).
      [
        'confirmation',
        {
          ...base,
          payload: { paymentId: ID, accountId: ID, amountMinor: '118000', paymentDate: DAY, approvals: ['backdate'] },
        },
      ],
      ['reversal', { ...base, payload: { paymentId: ID, requestId: ID, accountId: ID, amountMinor: '118000' } }],
    ]);
  });

  it('BR-COM-04: a malformed payload, or an event without its property, throws (retried, then dead-lettered)', async () => {
    const { notifier, calls } = recordingNotifier();
    for (const h of receivablesCatalogueHandlers(notifier)) {
      await expect(h.handle(env(h.eventType, { paymentId: 'nope' }))).rejects.toThrow(/malformed/);
      await expect(h.handle(env(h.eventType, PAYLOADS[h.eventType]!, null))).rejects.toThrow(/property/);
    }
    expect(calls).toEqual([]);
  });
});

describe('OQ-261 / OQ-332 the bookings staff notifier handlers', () => {
  it('ADR-0006: pending-approval and payment-reversed reach the staff notifier, parsed, on its own consumer', async () => {
    const calls: [string, unknown][] = [];
    const notifier = {
      handlePendingApproval: async (i: unknown) => (calls.push(['pending', i]), 'sent'),
      handlePaymentReversed: async (i: unknown) => (calls.push(['reversed', i]), 'sent'),
    } as unknown as BookingStaffNotifier;
    const handlers = bookingStaffHandlers(notifier);
    expect(handlers.map((h) => [h.eventType, h.consumer])).toEqual([
      [BookingEvents.pendingApproval, BOOKING_STAFF_NOTIFIER_CONSUMER],
      [BookingEvents.paymentReversed, BOOKING_STAFF_NOTIFIER_CONSUMER],
    ]);
    const core = {
      bookingId: ID,
      amenityId: ID,
      memberId: ID,
      unitId: null,
      startsAt: '2026-12-20T04:30:00.000Z',
      endsAt: '2026-12-20T05:30:00.000Z',
      headCount: 1,
      status: 'pending_approval',
      createdByKind: 'consumer',
    };
    await handlers[0]!.handle(env(BookingEvents.pendingApproval, core));
    await handlers[1]!.handle(
      env(BookingEvents.paymentReversed, {
        bookingId: ID,
        paymentId: ID,
        amenityId: ID,
        occurredAt: '2026-12-13T04:30:00.000Z',
      }),
    );
    expect(calls.map(([k]) => k)).toEqual(['pending', 'reversed']);
    expect(calls[1]![1]).toMatchObject({ tenantId: T, propertyId: P, payload: { bookingId: ID, paymentId: ID } });
    await expect(handlers[1]!.handle(env(BookingEvents.paymentReversed, { bookingId: 'x' }))).rejects.toThrow(
      /malformed/,
    );
  });
});

describe('ADR-0006 registration of the catalogue notices', () => {
  const deps = {
    pool: {} as never,
    kek: Buffer.alloc(32, 1),
    ids: { next: () => ID },
    clock: { now: () => new Date('2026-12-13T04:30:00Z') },
    pepper: 'worker-test-pepper-0123456789',
    nodeEnv: 'test',
    invitationSender: { send: async () => undefined } as never,
  };
  it('OQ-332: a composition asking for the catalogue notices (production) registers both consumers on their events', () => {
    const d = buildDispatcher({ ...deps, catalogueNotices: true } as unknown as WorkerDeps);
    for (const t of ReceivablesCatalogueNotifier.eventTypes)
      expect(d.consumersOf(t), t).toContain(RECEIVABLES_CATALOGUE_NOTIFIER_CONSUMER);
    for (const t of BookingStaffNotifier.eventTypes)
      expect(d.consumersOf(t), t).toContain(BOOKING_STAFF_NOTIFIER_CONSUMER);
  });

  it('ADR-0006: a composition without them (the earlier worker suites) registers neither consumer', () => {
    const d = buildDispatcher(deps as unknown as WorkerDeps);
    for (const t of [...ReceivablesCatalogueNotifier.eventTypes, ...BookingStaffNotifier.eventTypes]) {
      expect(d.consumersOf(t)).not.toContain(RECEIVABLES_CATALOGUE_NOTIFIER_CONSUMER);
      expect(d.consumersOf(t)).not.toContain(BOOKING_STAFF_NOTIFIER_CONSUMER);
    }
  });
});

// ---- contract-tester additions (I7 slice 5 mutation review) ----
describe('BR-COM-04 retry budget of the catalogue consumers (mutation review)', () => {
  it('BR-COM-04: every catalogue and staff notifier handler runs on the notification budget (3 retries), not the default 5 (H03, H07)', () => {
    const receivables = receivablesCatalogueHandlers({} as ReceivablesCatalogueNotifier);
    const staff = bookingStaffHandlers({} as BookingStaffNotifier);
    for (const h of [...receivables, ...staff]) expect(h.attempts, `${h.consumer} ${h.eventType}`).toBe(4);
  });
});

// ---- contract-tester additions (I7 slice 5 mutation review); prepend: import { createHmac } from 'node:crypto'; import { destinationHmacKey } from '../composition/build';
describe('OQ-343 / ADR-0018 addendum D the worker destination HMAC key (mutation review)', () => {
  it('OQ-343: the key is HMAC-SHA-256(pepper, "propsquare/communications/secret-destination/v1"), the derivation the API uses (H11)', () => {
    const pepper = 'synthetic-pepper-for-key-derivation';
    expect(
      destinationHmacKey(pepper).equals(
        createHmac('sha256', pepper).update('propsquare/communications/secret-destination/v1').digest(),
      ),
    ).toBe(true);
  });
});

describe('R32 m4 the bookings staff handler parses leniently (OQ-128)', () => {
  it('m4: a pending-approval payload with a field added by a later producer is accepted (additive change)', async () => {
    const calls: unknown[] = [];
    const notifier = {
      handlePendingApproval: async (i: unknown) => (calls.push(i), 'sent'),
      handlePaymentReversed: async (i: unknown) => (calls.push(i), 'sent'),
    } as unknown as BookingStaffNotifier;
    const [pending] = bookingStaffHandlers(notifier);
    const payload = {
      bookingId: ID,
      amenityId: ID,
      memberId: ID,
      unitId: null,
      startsAt: '2026-12-20T04:30:00.000Z',
      endsAt: '2026-12-20T05:30:00.000Z',
      headCount: 1,
      status: 'pending_approval',
      createdByKind: 'consumer',
      addedLater: 'synthetic',
    };
    await pending!.handle(env(BookingEvents.pendingApproval, payload));
    expect(calls).toHaveLength(1);
    await expect(pending!.handle(env(BookingEvents.pendingApproval, { bookingId: 'nope' }))).rejects.toThrow(
      /malformed/,
    );
  });
});
