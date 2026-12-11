import {
  checkNotificationRequest,
  notificationRequestedPayload,
  type NotificationRequest,
} from '@propsquare/application-kernel';
import { MessageQueuedPayloadSchema, NotificationRequestedPayloadSchema } from '@propsquare/contracts';
import { describe, expect, it } from 'vitest';

/**
 * I7 slice 3 (OQ-342, OQ-341, ADR-0018 "Producers parse strictly"): the application kernel's request writer may not import Zod or
 * the contracts, so its checker mirrors `NotificationRequestedPayloadSchema`. Proven here, where both are visible: every request
 * the writer accepts parses strictly under the contract, and every one it refuses is refused by the contract too.
 */
const T = '0195f3a0-0000-7000-8000-0000000000aa';
const P = '0195f3a0-0000-7000-8000-0000000000bb';
const M = '0195f3a0-0000-7000-8000-0000000000ee';
const base: NotificationRequest = {
  tenantId: T,
  propertyId: P,
  recipient: { memberId: M },
  templateKey: 'receivables.invoice.issued',
  data: {},
  idempotencyKey: M,
};

const DATA: Record<string, unknown>[] = [
  { invoiceId: M },
  { invoiceId: 'GM-42' },
  { invoiceId: M.toUpperCase() },
  { amountMinor: '0' },
  { amountMinor: '012' },
  { amountMinor: '9223372036854775807' },
  { amountMinor: '9223372036854775808' },
  { amountMinor: '-1' },
  { startsAt: '2026-12-20T12:30:00.000Z' },
  { startsAt: '2026-12-20T12:30:00Z' },
  { startsAt: '2026-12-20T12:30:00+05:30' },
  { startsAt: '2026-12-20' },
  { dueDate: '2026-02-28' },
  { dueDate: '2026-02-30' },
  { dueDate: '2026-2-3' },
  { offsetHours: 0 },
  { offsetHours: 1.5 },
  { offsetHours: -1 },
  { receiptVersion: 3 },
  { runCount: '3' },
  { state: 'issued' },
  { state: 'Issued' },
  { state: 'two words' },
  { state: null },
  { flag: true },
  { nested: { a: 1 } },
  { Upper: 'x' },
  { 'with-dash': 'x' },
  { payerName: 'Synthetic Person' },
];

describe('OQ-341 the kernel request checker agrees with the contract', () => {
  it.each(DATA.map((d) => [JSON.stringify(d), d]))('OQ-341: data %s', (_label, data) => {
    const request = { ...base, data: data as never };
    const writerAccepts = checkNotificationRequest(request) === null;
    const contractAccepts = NotificationRequestedPayloadSchema.safeParse(notificationRequestedPayload(request)).success;
    expect(writerAccepts).toBe(contractAccepts);
  });

  it.each([
    [{ recipient: { userId: M } }],
    [{ recipient: { staffPermission: 'booking:update' } }],
    [{ recipient: { staffPermission: 'booking:fly' } }],
    [{ recipient: { memberId: 'x' } }],
    [{ channel: 'email' as const }],
    [{ unitId: P }],
    [{ unitId: 'u-1' }],
    [{ templateKey: 'Invoice' }],
    [{ idempotencyKey: `${M}:billing-contact` }],
    [{ idempotencyKey: 'has space' }],
  ])('OQ-342: request %j', (over) => {
    const request = { ...base, ...over } as NotificationRequest;
    const writerAccepts = checkNotificationRequest(request) === null;
    const contractAccepts = NotificationRequestedPayloadSchema.safeParse(notificationRequestedPayload(request)).success;
    expect(writerAccepts).toBe(contractAccepts);
  });

  it('ADR-0018: the message.queued.v1 payload intake writes parses under its contract', () => {
    expect(MessageQueuedPayloadSchema.safeParse({ messageId: M, channel: 'email', notBefore: null }).success).toBe(
      true,
    );
    expect(MessageQueuedPayloadSchema.safeParse({ messageId: M, channel: 'in_app', notBefore: null }).success).toBe(
      false,
    );
  });
});
