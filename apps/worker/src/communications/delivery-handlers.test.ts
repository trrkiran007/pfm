import type { DispatchOutcome, IntakeOutcome, NoticeRequestInput } from '@propsquare/application-communications';
import type { EventEnvelope } from '@propsquare/contracts';
import { describe, expect, it, vi } from 'vitest';
import { deliveryHandlers, timedDispatchJobOf } from './delivery-handlers';

/**
 * I7 slice 3 (COM-01, BR-COM-02, BR-COM-04, BR-COM-06, OQ-128, OQ-341, ADR-0018): the worker's intake and dispatch consumers. Each
 * producing context's `notification.requested.v1` is parsed leniently and handed to intake; the plan-limit alert becomes the
 * tenant admins' notice; `message.queued.v1` makes one send attempt. A malformed payload throws (the queue retries and
 * dead-letters it, no silent drop); a provider failure does not (the sweep retries it, BR-COM-04).
 */
const T = '0196f3e2-0000-7aaa-8bbb-000000000001';
const P = '0196f3e2-0000-7aaa-8bbb-000000000002';
const M = '0196f3e2-0000-7aaa-8bbb-000000000003';
const E = '0196f3e2-0000-7aaa-8bbb-000000000004';

const envelope = (type: string, payload: unknown, propertyId: string | null = P): EventEnvelope => ({
  id: E,
  type,
  occurredAt: '2026-12-11T04:30:00.000Z',
  tenantId: T,
  propertyId,
  aggregateId: M,
  payload: payload as Record<string, unknown>,
  traceparent: null,
});

const OUT: IntakeOutcome = { duplicate: false, notifications: 1, messages: 1, inApp: 1 };
function services(dispatchOutcome: DispatchOutcome = { status: 'sent', providerMessageId: 'fake-1' }) {
  const intake = { handle: vi.fn(async (_i: NoticeRequestInput) => OUT), planLimitReached: vi.fn(async () => OUT) };
  const dispatch = { dispatch: vi.fn(async () => dispatchOutcome) };
  const handlers = deliveryHandlers({ intake, dispatch });
  const byType = (type: string) => {
    const h = handlers.find((x) => x.eventType === type);
    if (!h) throw new Error(`no handler for ${type}`);
    return h;
  };
  return { intake, dispatch, handlers, byType };
}

const request = {
  templateKey: 'booking.confirmed',
  idempotencyKey: E,
  recipient: { kind: 'member', memberId: M },
  channel: null,
  unitId: null,
  data: { bookingId: M, startsAt: '2026-12-12T04:30:00.000Z' },
};

describe('I7 slice 3 worker delivery consumers', () => {
  it('ADR-0018: intake consumes the bookings, receivables and identity requests, the plan-limit alert, and dispatch the queued message', () => {
    const { handlers } = services();
    expect(handlers.map((h) => [h.consumer, h.eventType])).toEqual([
      ['communications.intake', 'bookings.notification.requested.v1'],
      ['communications.intake', 'receivables.notification.requested.v1'],
      ['communications.intake', 'identity.notification.requested.v1'],
      ['communications.plan-limit-notice', 'communications.usage.plan-limit-reached.v1'],
      ['communications.dispatch', 'communications.message.queued.v1'],
    ]);
  });

  it('COM-01 / OQ-128: a request is parsed leniently (an unknown key is ignored) and handed to intake with the envelope ids', async () => {
    const { intake, byType } = services();
    await byType('bookings.notification.requested.v1').handle(
      envelope('bookings.notification.requested.v1', { ...request, laterField: 'x' }),
    );
    expect(intake.handle).toHaveBeenCalledWith({
      eventId: E,
      eventType: 'bookings.notification.requested.v1',
      tenantId: T,
      propertyId: P,
      // A15 (R26 / OQ-371): the envelope's instant travels with the request, for the backfill-wait alert.
      occurredAt: '2026-12-11T04:30:00.000Z',
      request: {
        templateKey: 'booking.confirmed',
        idempotencyKey: E,
        recipient: { kind: 'member', memberId: M },
        channel: null,
        unitId: null,
        data: { bookingId: M, startsAt: '2026-12-12T04:30:00.000Z' },
      },
    });
  });

  it('OQ-341 / ADR-0006: a request outside the contract (free text, a contact) throws so the job retries and dead-letters; intake is not called', async () => {
    const { intake, byType } = services();
    const h = byType('receivables.notification.requested.v1');
    await expect(
      h.handle(
        envelope('receivables.notification.requested.v1', { ...request, data: { memberName: 'Synthetic Resident' } }),
      ),
    ).rejects.toThrow(/malformed/);
    await expect(
      h.handle(envelope('receivables.notification.requested.v1', { ...request, recipient: { kind: 'phone' } })),
    ).rejects.toThrow(/malformed/);
    expect(intake.handle).not.toHaveBeenCalled();
  });

  it('OQ-332: a staff audience without a property is malformed (it is resolved in the envelope property)', async () => {
    const { byType } = services();
    await expect(
      byType('bookings.notification.requested.v1').handle(
        envelope(
          'bookings.notification.requested.v1',
          { ...request, recipient: { kind: 'staff', permission: 'booking:approve' } },
          null,
        ),
      ),
    ).rejects.toThrow(/property/);
  });

  it('BR-COM-06: the plan-limit alert of the month becomes the tenant admins notice', async () => {
    const { intake, byType } = services();
    await byType('communications.usage.plan-limit-reached.v1').handle(
      envelope(
        'communications.usage.plan-limit-reached.v1',
        { usageMonth: '2026-12', limitCount: 10, totalCount: 10 },
        null,
      ),
    );
    expect(intake.planLimitReached).toHaveBeenCalledWith({
      eventId: E,
      tenantId: T,
      payload: { usageMonth: '2026-12', limitCount: 10, totalCount: 10 },
    });
  });

  it('BR-COM-04: dispatch makes one attempt; a transient failure (retry) or a permanent one (failed) does not throw', async () => {
    for (const outcome of [
      { status: 'retry', notBefore: new Date('2026-12-11T04:31:00.000Z'), code: 'provider_timeout' },
      { status: 'failed', code: 'invalid_address' },
      { status: 'skipped' },
      { status: 'superseded' },
      { status: 'cancelled', reason: 'opted_out' },
    ] as DispatchOutcome[]) {
      const { dispatch, byType } = services(outcome);
      await byType('communications.message.queued.v1').handle(
        envelope('communications.message.queued.v1', { messageId: M, channel: 'email', notBefore: null }),
      );
      expect(dispatch.dispatch).toHaveBeenCalledWith({ tenantId: T, propertyId: P, messageId: M });
    }
  });

  it('ADR-0006: an unexpected dispatch error propagates (the queue retries, then dead-letters with an alert)', async () => {
    const { dispatch, byType } = services();
    dispatch.dispatch.mockRejectedValueOnce(new Error('connection reset'));
    await expect(
      byType('communications.message.queued.v1').handle(
        envelope('communications.message.queued.v1', { messageId: M, channel: 'email', notBefore: null }),
      ),
    ).rejects.toThrow('connection reset');
    await expect(
      byType('communications.message.queued.v1').handle(
        envelope('communications.message.queued.v1', { messageId: 'x' }),
      ),
    ).rejects.toThrow(/malformed/);
  });
});

/**
 * I7 slice 6 (COM-03, BR-COM-02, ADR-0018): `communications.dues-reminder.due.v1`, written by the scheduler with each occurrence,
 * becomes the dues reminder notice through intake (its own consumer). Parsed strictly (a Communications event, ids only); a
 * malformed payload or one without a property throws, so the queue retries and dead-letters it.
 */
describe('I7 slice 6 the dues reminder consumer', () => {
  const payload = {
    requestKey: `dues-reminder:${M}:-3`,
    invoiceId: M,
    dueDate: '2027-02-03',
    offsetDays: -3,
    memberId: M,
    unitId: null,
    channel: null,
  };
  const withReminders = () => {
    const base = services();
    const reminders = { duesReminderDue: vi.fn(async () => OUT) };
    const handlers = deliveryHandlers({ intake: base.intake, dispatch: base.dispatch, reminders });
    return {
      handlers,
      reminders,
      handler: handlers.find((h) => h.eventType === 'communications.dues-reminder.due.v1'),
    };
  };

  it('COM-03: appended last when the composition binds it, under its own consumer; absent otherwise', () => {
    const { handlers, handler } = withReminders();
    expect(handlers.at(-1)).toBe(handler);
    expect([handler?.consumer, handler?.eventType]).toEqual([
      'communications.dues-reminder',
      'communications.dues-reminder.due.v1',
    ]);
    expect(services().handlers.some((h) => h.eventType === 'communications.dues-reminder.due.v1')).toBe(false);
  });

  it('COM-03: the payload is handed to intake with the envelope ids', async () => {
    const { reminders, handler } = withReminders();
    await handler!.handle(envelope('communications.dues-reminder.due.v1', payload));
    expect(reminders.duesReminderDue).toHaveBeenCalledWith({ eventId: E, tenantId: T, propertyId: P, payload });
  });

  it('ADR-0018 / ADR-0008: a malformed payload (a document number, an unknown key) or no property throws; intake is not called', async () => {
    const { reminders, handler } = withReminders();
    for (const bad of [{ ...payload, invoiceNumber: 'GM/2026-27/0001' }, { ...payload, requestKey: 'x' }, {}])
      await expect(handler!.handle(envelope('communications.dues-reminder.due.v1', bad))).rejects.toThrow(/malformed/);
    await expect(handler!.handle(envelope('communications.dues-reminder.due.v1', payload, null))).rejects.toThrow(
      /property/,
    );
    expect(reminders.duesReminderDue).not.toHaveBeenCalled();
  });
});

/**
 * I7 slice 7 (COM-04, BR-COM-02; I7.md "Events"): `communications.announcement.send-requested.v1` runs the announcement fan-out
 * under its own inbox consumer. Parsed strictly (the announcement id only); a malformed payload, or one without a property, throws
 * (ids only), so the queue retries and dead-letters it.
 */
describe('COM-04 the announcement fan-out consumer', () => {
  const SEND = 'communications.announcement.send-requested.v1';
  const A = '0196f3e2-0000-7aaa-8bbb-000000000005';
  const withAnnouncements = () => {
    const base = services();
    const reminders = { duesReminderDue: vi.fn(async () => OUT) };
    const announcements = {
      run: vi.fn(async () => ({ kind: 'sent' as const, recipients: 2, notified: 2 })),
    };
    const handlers = deliveryHandlers({ intake: base.intake, dispatch: base.dispatch, reminders, announcements });
    return { handlers, announcements, handler: handlers.find((h) => h.eventType === SEND) };
  };

  it('COM-04: appended last when the composition binds it, under its own consumer; absent otherwise', () => {
    const { handlers, handler } = withAnnouncements();
    expect(handlers.at(-1)).toBe(handler);
    expect([handler?.consumer, handler?.eventType]).toEqual(['communications.announcement-fanout', SEND]);
    expect(services().handlers.some((h) => h.eventType === SEND)).toBe(false);
  });

  it('COM-04: the fan-out runs with the envelope ids and the announcement id', async () => {
    const { announcements, handler } = withAnnouncements();
    await handler!.handle(envelope(SEND, { announcementId: A }));
    expect(announcements.run).toHaveBeenCalledWith({ tenantId: T, propertyId: P, announcementId: A, eventId: E });
  });

  it('COM-04: a malformed payload or a missing property throws (ids only); the fan-out is not run', async () => {
    const { announcements, handler } = withAnnouncements();
    await expect(handler!.handle(envelope(SEND, { announcementId: 'GM-1' }))).rejects.toThrow(
      new RegExp(`malformed ${SEND} payload for event ${E}`),
    );
    await expect(handler!.handle(envelope(SEND, { announcementId: A, title: 'x' }))).rejects.toThrow(/malformed/);
    await expect(handler!.handle(envelope(SEND, { announcementId: A }, null))).rejects.toThrow(/property/);
    expect(announcements.run).not.toHaveBeenCalled();
  });
});

/**
 * I7 slice 7 fix pass (owner ruling R47, OQ-434): `communications.announcement.auto-cancelled.v1` becomes the author's in-app
 * notice through intake, under its own inbox consumer. Parsed strictly; a malformed payload or one without a property throws.
 */
describe('R47 the auto-cancelled announcement consumer', () => {
  const AUTO = 'communications.announcement.auto-cancelled.v1';
  const A = '0196f3e2-0000-7aaa-8bbb-000000000005';
  const U = '0196f3e2-0000-7aaa-8bbb-000000000006';
  const withNotices = () => {
    const base = services();
    const announcements = { run: vi.fn(async () => ({ kind: 'sent' as const, recipients: 0, notified: 0 })) };
    const announcementNotices = { announcementAutoCancelled: vi.fn(async () => OUT) };
    const handlers = deliveryHandlers({
      intake: base.intake,
      dispatch: base.dispatch,
      announcements,
      announcementNotices,
    });
    return { handlers, announcementNotices, handler: handlers.find((h) => h.eventType === AUTO) };
  };

  it('R47: appended last when the composition binds it, under its own consumer; absent otherwise', () => {
    const { handlers, handler } = withNotices();
    expect(handlers.at(-1)).toBe(handler);
    expect([handler?.consumer, handler?.eventType]).toEqual(['communications.announcement-auto-cancelled', AUTO]);
    expect(services().handlers.some((h) => h.eventType === AUTO)).toBe(false);
  });

  it('R47: intake is asked with the envelope ids and the payload (the author, or null)', async () => {
    const { announcementNotices, handler } = withNotices();
    const payload = { announcementId: A, cancelReason: 'too_late', authorUserId: U };
    await handler!.handle(envelope(AUTO, payload));
    await handler!.handle(envelope(AUTO, { ...payload, authorUserId: null }));
    expect(announcementNotices.announcementAutoCancelled.mock.calls).toEqual([
      [{ eventId: E, tenantId: T, propertyId: P, payload }],
      [{ eventId: E, tenantId: T, propertyId: P, payload: { ...payload, authorUserId: null } }],
    ]);
  });

  it('R47: a malformed payload or a missing property throws (ids only); intake is not asked', async () => {
    const { announcementNotices, handler } = withNotices();
    const payload = { announcementId: A, cancelReason: 'too_late', authorUserId: U };
    await expect(handler!.handle(envelope(AUTO, { ...payload, cancelReason: 'cancelled' }))).rejects.toThrow(
      new RegExp(`malformed ${AUTO} payload for event ${E}`),
    );
    await expect(handler!.handle(envelope(AUTO, { ...payload, title: 'x' }))).rejects.toThrow(/malformed/);
    await expect(handler!.handle(envelope(AUTO, payload, null))).rejects.toThrow(/property/);
    expect(announcementNotices.announcementAutoCancelled).not.toHaveBeenCalled();
  });
});

describe('R54 / R57 (I7 slice 8 fix pass) the timed dispatch of held messages and the property zone consumer', () => {
  const NOT_BEFORE = '2026-12-15T01:30:00.000Z';
  const AT = Date.parse(NOT_BEFORE);

  function quietServices() {
    const intake = { handle: vi.fn(async (_i: NoticeRequestInput) => OUT), planLimitReached: vi.fn(async () => OUT) };
    const dispatch = { dispatch: vi.fn(async (): Promise<DispatchOutcome> => ({ status: 'skipped' })) };
    const zones = { propertyChanged: vi.fn(async () => ({ moved: 1 })) };
    const handlers = deliveryHandlers({ intake, dispatch, timedDispatch: dispatch, zones });
    const byType = (type: string) => {
      const h = handlers.find((x) => x.eventType === type);
      if (!h) throw new Error(`no handler for ${type}`);
      return h;
    };
    return { dispatch, zones, handlers, byType };
  }

  it('R54 / R57: the timed dispatch and the zone consumer are appended after every earlier consumer (R1)', () => {
    expect(quietServices().handlers.map((h) => [h.consumer, h.eventType])).toEqual([
      ['communications.intake', 'bookings.notification.requested.v1'],
      ['communications.intake', 'receivables.notification.requested.v1'],
      ['communications.intake', 'identity.notification.requested.v1'],
      ['communications.plan-limit-notice', 'communications.usage.plan-limit-reached.v1'],
      ['communications.dispatch', 'communications.message.queued.v1'],
      ['communications.dispatch', 'communications.message.rescheduled.v1'],
      ['communications.quiet-hours-zone', 'tenancy.property.updated.v1'],
    ]);
  });

  it('R54: message.rescheduled.v1 makes one dispatch attempt of its message under the envelope tenant and property; a malformed one throws', async () => {
    const { dispatch, byType } = quietServices();
    const h = byType('communications.message.rescheduled.v1');
    await h.handle(envelope(h.eventType, { messageId: M, channel: 'email', notBefore: NOT_BEFORE }));
    expect(dispatch.dispatch).toHaveBeenCalledWith({ tenantId: T, propertyId: P, messageId: M });
    await expect(h.handle(envelope(h.eventType, { messageId: M, channel: 'email', notBefore: null }))).rejects.toThrow(
      `malformed communications.message.rescheduled.v1 payload for event ${E}`,
    );
  });

  it('R57: tenancy.property.updated.v1 moves the property holds (propertyChanged with the event id); one without a property throws', async () => {
    const { zones, byType } = quietServices();
    const h = byType('tenancy.property.updated.v1');
    await h.handle(envelope(h.eventType, { version: 4, status: 'active' }));
    expect(zones.propertyChanged).toHaveBeenCalledWith({ eventId: E, tenantId: T, propertyId: P });
    await expect(h.handle(envelope(h.eventType, { version: 4, status: 'active' }, null))).rejects.toThrow(
      `tenancy.property.updated.v1 without a property: event ${E}`,
    );
    await expect(h.handle(envelope(h.eventType, { version: 'four' }))).rejects.toThrow(/malformed/);
  });

  it('R54: a held message.queued.v1 and every message.rescheduled.v1 become a job delayed to notBefore, keyed <messageId>@<epoch ms>; others keep the event id', () => {
    const queued = envelope('communications.message.queued.v1', {
      messageId: M,
      channel: 'email',
      notBefore: NOT_BEFORE,
    });
    expect(timedDispatchJobOf(queued, AT - 60_000)).toEqual({ jobId: `${M}@${AT}`, delayMs: 60_000 });
    const due = envelope('communications.message.rescheduled.v1', {
      messageId: M,
      channel: 'email',
      notBefore: NOT_BEFORE,
    });
    expect(timedDispatchJobOf(due, AT + 5_000)).toEqual({ jobId: `${M}@${AT}`, delayMs: 0 });
    // BullMQ 5 refuses a custom id with a single ':' (only the legacy three-part repeat ids may contain it).
    expect(timedDispatchJobOf(due, AT)?.jobId).not.toContain(':');
    expect(
      timedDispatchJobOf(
        envelope('communications.message.queued.v1', { messageId: M, channel: 'email', notBefore: null }),
        AT,
      ),
    ).toBeNull();
    expect(
      timedDispatchJobOf(envelope('communications.usage.plan-limit-reached.v1', { notBefore: NOT_BEFORE }), AT),
    ).toBeNull();
    expect(
      timedDispatchJobOf(envelope('communications.message.rescheduled.v1', { messageId: M, notBefore: 'soon' }), AT),
    ).toBeNull();
  });
});
