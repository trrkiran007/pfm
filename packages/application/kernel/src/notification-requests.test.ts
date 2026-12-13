import { describe, expect, it } from 'vitest';
import type { OutboxEvent } from './outbox';
import { OutboxNotificationRequestWriter, checkNotificationRequest, type NotificationRequest } from './notifications';

/**
 * I7 slice 3 (OQ-342, OQ-341, ADR-0018 "Request"): a producing context requests a notice through its own unit of work; the writer
 * appends `<context>.notification.requested.v1` to that context's outbox in the same transaction. Producers parse strictly: the
 * template data is the OQ-341 allowlist by key suffix, and nothing else leaves.
 */
const T = '0195f3a0-0000-7000-8000-0000000000aa';
const P = '0195f3a0-0000-7000-8000-0000000000bb';
const M = '0195f3a0-0000-7000-8000-0000000000ee';
const E = '0195f3a0-0000-7000-8000-0000000000e1';
const REQ_ID = '0195f3a0-0000-7000-8000-0000000000f1';

const request = (over: Partial<NotificationRequest> & { unitId?: string | null } = {}) => ({
  tenantId: T,
  propertyId: P,
  recipient: { memberId: M },
  templateKey: 'receivables.invoice.issued',
  data: { invoiceId: M, dueDate: '2026-12-15', totalMinor: '1250000' },
  idempotencyKey: E,
  ...over,
});

function writer() {
  const appended: OutboxEvent[] = [];
  const w = new OutboxNotificationRequestWriter(
    { append: async (e) => void appended.push(e) },
    'receivables.notification.requested.v1',
    { next: () => REQ_ID },
  );
  return { w, appended };
}

describe('OQ-342 notice request writer (tx.notifications.request)', () => {
  it('OQ-342: one request appends one <context>.notification.requested.v1 with the shared payload; the aggregate is the request id', async () => {
    const { w, appended } = writer();
    await w.request(request({ unitId: P }));
    expect(appended).toEqual([
      {
        type: 'receivables.notification.requested.v1',
        tenantId: T,
        propertyId: P,
        aggregateId: REQ_ID,
        payload: {
          templateKey: 'receivables.invoice.issued',
          idempotencyKey: E,
          recipient: { kind: 'member', memberId: M },
          channel: null,
          unitId: P,
          data: { invoiceId: M, dueDate: '2026-12-15', totalMinor: '1250000' },
        },
      },
    ]);
  });

  it('ADR-0018 (architect M4): a channel restricts the request; no channel is null (every channel the policy allows)', async () => {
    const { w, appended } = writer();
    await w.request(request({ channel: 'email' }));
    await w.request(request({ recipient: { userId: M } }));
    expect(appended[0]?.payload).toMatchObject({ channel: 'email', unitId: null });
    expect(appended[1]?.payload).toMatchObject({ channel: null, recipient: { kind: 'user', userId: M } });
  });

  it('OQ-332: a staff audience is written by its permission and needs a property', async () => {
    const { w, appended } = writer();
    await w.request(request({ recipient: { staffPermission: 'booking:update' } }));
    expect(appended[0]?.payload).toMatchObject({ recipient: { kind: 'staff', permission: 'booking:update' } });
    await expect(
      w.request(request({ propertyId: null, recipient: { staffPermission: 'booking:update' } })),
    ).rejects.toThrow(/staff audience needs a property/);
  });

  it('OQ-341: every allowlisted shape passes; null is an absent fact', () => {
    expect(
      checkNotificationRequest(
        request({
          data: {
            bookingId: M,
            amountMinor: '0',
            startsAt: '2026-12-20T12:30:00.000Z',
            dueDate: '2026-02-28',
            offsetHours: 24,
            runCount: 0,
            receiptVersion: 3,
            state: 'issued',
            cancelInitiator: null,
          },
        }),
      ),
    ).toBeNull();
  });

  it('OQ-341: a name, contact, document number, fraction, boolean or free text is refused (strict producer parse)', async () => {
    const bad: Array<Record<string, string | number | boolean | null>> = [
      { invoiceNo: 'GM/2026-27/000042' },
      { payerName: 'Asha Example' },
      { contact: 'a@example.test' },
      { amountMinor: '12.50' },
      { amountMinor: '012' },
      { invoiceId: 'GM-42' },
      { startsAt: '20-12-2026' },
      { dueDate: '2026-02-30' },
      { offsetHours: 1.5 },
      { offsetHours: -1 },
      { flag: true },
      { Upper: 'x' },
    ];
    for (const data of bad) {
      expect(checkNotificationRequest(request({ data: data as never })), JSON.stringify(data)).not.toBeNull();
      const { w, appended } = writer();
      await expect(w.request(request({ data: data as never }))).rejects.toThrow(/OQ-341/);
      expect(appended).toHaveLength(0);
    }
  });

  it('ADR-0018: a malformed template key or source key is refused', () => {
    expect(checkNotificationRequest(request({ templateKey: 'Invoice Issued' }))).not.toBeNull();
    expect(checkNotificationRequest(request({ idempotencyKey: 'has space' }))).not.toBeNull();
    expect(checkNotificationRequest(request({ idempotencyKey: `${E}:billing-contact` }))).toBeNull();
  });
});

describe('OQ-392 / OQ-393 (R32 m1, R35) a staff audience of several permissions, roles and an excluded user', () => {
  it('OQ-392: further permissions, approver roles and excluded users are written (additive); absent ones are not', async () => {
    const { w, appended } = writer();
    await w.request(
      request({
        recipient: {
          staffPermission: 'payment:update',
          alsoPermissions: ['payment.reversal:update'],
          staffRoles: ['ACCOUNTANT'],
          exceptUserIds: [M],
        },
      }),
    );
    expect(appended[0]?.payload).toMatchObject({
      recipient: {
        kind: 'staff',
        permission: 'payment:update',
        alsoPermissions: ['payment.reversal:update'],
        roles: ['ACCOUNTANT'],
        exceptUserIds: [M],
      },
    });
    await w.request(request({ recipient: { staffPermission: 'booking:update' } }));
    expect(appended[1]?.payload.recipient).toEqual({ kind: 'staff', permission: 'booking:update' });
  });
  it('OQ-392: each part is shape-checked', () => {
    expect(
      checkNotificationRequest(
        request({ recipient: { staffPermission: 'payment:update', alsoPermissions: ['x'] as never } }),
      ),
    ).toMatch(/alsoPermissions/);
    expect(
      checkNotificationRequest(request({ recipient: { staffPermission: 'payment:update', staffRoles: ['admin'] } })),
    ).toMatch(/staffRoles/);
    expect(
      checkNotificationRequest(request({ recipient: { staffPermission: 'payment:update', exceptUserIds: ['me'] } })),
    ).toMatch(/exceptUserIds/);
  });
});
