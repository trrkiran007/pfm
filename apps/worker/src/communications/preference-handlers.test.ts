import type { EventEnvelope } from '@propsquare/contracts';
import { describe, expect, it } from 'vitest';
import { EventDispatcher } from '../dispatcher';
import {
  MemberCreatedPreferencesHandler,
  MemberNotificationPrefsChangedHandler,
  preferenceHandlers,
} from './preference-handlers';

/**
 * I7 slice 2 (OQ-329, ADR-0006): the worker consumers that seed and mirror the Communications preferences from residency's
 * events. The handlers parse the payload (a malformed one throws, so the job retries and dead-letters) and pass ids and flags
 * to the seeder; idempotency is the seeder's inbox (tested in the application and infrastructure suites).
 */
const TENANT = '0195f3a0-0000-7000-8000-000000000001';
const PROPERTY = '0195f3a0-0000-7000-8000-000000000003';
const MEMBER = '0195f3a0-0000-7000-8000-000000000009';
const EVENT = '0195f3a0-0000-7000-8000-000000000010';

const envelope = (
  type: string,
  payload: Record<string, unknown>,
  propertyId: string | null = PROPERTY,
): EventEnvelope => ({
  id: EVENT,
  type,
  occurredAt: '2026-12-11T04:30:00.000Z',
  tenantId: TENANT,
  propertyId,
  aggregateId: MEMBER,
  payload,
  traceparent: null,
});

function seeder() {
  const calls: { kind: string; input: Record<string, unknown> }[] = [];
  return {
    calls,
    port: {
      memberCreated: async (input: Record<string, unknown>) => {
        calls.push({ kind: 'created', input });
        return { ok: true as const, value: { duplicate: false, seeded: true } };
      },
      legacyPrefsChanged: async (input: Record<string, unknown>) => {
        calls.push({ kind: 'changed', input });
        return { ok: true as const, value: { duplicate: false, applied: true } };
      },
    },
  };
}

describe('OQ-329 the preference consumers', () => {
  it('OQ-329: member.created.v1 seeds with the I2 flags (or none when the event predates slice 2)', async () => {
    const s = seeder();
    const h = new MemberCreatedPreferencesHandler(s.port as never);
    expect([h.consumer, h.eventType]).toEqual(['communications.preferences-seeder', 'residency.member.created.v1']);
    await h.handle(
      envelope('residency.member.created.v1', {
        memberNo: null,
        status: 'active',
        notificationPrefs: { email: false, sms: true, push: true },
      }),
    );
    await h.handle(envelope('residency.member.created.v1', { memberNo: 'M-1', status: 'invited' }));
    expect(s.calls).toEqual([
      {
        kind: 'created',
        input: {
          consumer: 'communications.preferences-seeder',
          eventId: EVENT,
          tenantId: TENANT,
          propertyId: PROPERTY,
          memberId: MEMBER,
          legacy: { email: false, sms: true, push: true },
        },
      },
      {
        kind: 'created',
        input: expect.objectContaining({ legacy: null }),
      },
    ]);
  });

  it('OQ-329: notification-prefs-changed.v1 mirrors with the member version, before and after', async () => {
    const s = seeder();
    const h = new MemberNotificationPrefsChangedHandler(s.port as never);
    expect([h.consumer, h.eventType]).toEqual([
      'communications.preferences-mirror',
      'residency.member.notification-prefs-changed.v1',
    ]);
    await h.handle(
      envelope('residency.member.notification-prefs-changed.v1', {
        memberVersion: 4,
        notificationPrefs: { email: false, sms: false, push: true },
        previousNotificationPrefs: { email: true, sms: false, push: true },
      }),
    );
    expect(s.calls[0]?.input).toEqual({
      consumer: 'communications.preferences-mirror',
      eventId: EVENT,
      tenantId: TENANT,
      propertyId: PROPERTY,
      memberId: MEMBER,
      memberVersion: 4,
      before: { email: true, sms: false, push: true },
      after: { email: false, sms: false, push: true },
    });
  });

  it('ADR-0006: a malformed payload or an event without a property throws (retried, then dead-lettered)', async () => {
    const s = seeder();
    const created = new MemberCreatedPreferencesHandler(s.port as never);
    await expect(
      created.handle(
        envelope('residency.member.created.v1', { memberNo: null, status: 'active', notificationPrefs: {} }),
      ),
    ).rejects.toThrow(/malformed/);
    await expect(
      created.handle(envelope('residency.member.created.v1', { memberNo: null, status: 'active' }, null)),
    ).rejects.toThrow(/property/);
    const changed = new MemberNotificationPrefsChangedHandler(s.port as never);
    await expect(
      changed.handle(envelope('residency.member.notification-prefs-changed.v1', { memberVersion: 0 })),
    ).rejects.toThrow(/malformed/);
    expect(s.calls).toEqual([]);
  });

  it('ADR-0006: both consumers read from the residency outbox, which the worker drains', () => {
    const d = new EventDispatcher();
    for (const h of preferenceHandlers(seeder().port as never)) d.register(h);
    expect(d.sourceSchemas).toEqual(['residency']);
    expect(d.consumersOf('residency.member.created.v1')).toEqual(['communications.preferences-seeder']);
  });
});

// ---- proposed (kills M60): append to apps/worker/src/communications/preference-handlers.test.ts
describe('ADR-0006 a failed seeder result is retried (proposed)', () => {
  it('ADR-0006: when the seeder answers an error (e.g. VERSION_CONFLICT) both consumers throw so BullMQ retries and dead-letters', async () => {
    const failing = {
      memberCreated: async () => ({ ok: false, error: { code: 'VERSION_CONFLICT' } }) as never,
      legacyPrefsChanged: async () => ({ ok: false, error: { code: 'VERSION_CONFLICT' } }) as never,
    };
    const [created, mirror] = preferenceHandlers(failing);
    const env = (type: string, payload: unknown) => ({
      id: '0195f3a0-0000-7000-8000-000000009001',
      type,
      occurredAt: '2026-12-11T04:30:00.000Z',
      tenantId: '0195f3a0-0000-7000-8000-000000009002',
      propertyId: '0195f3a0-0000-7000-8000-000000009003',
      aggregateId: '0195f3a0-0000-7000-8000-000000009004',
      payload,
      traceparent: null,
    });
    await expect(
      created!.handle(env('residency.member.created.v1', { memberNo: 'M-1', status: 'active' }) as never),
    ).rejects.toThrow(/VERSION_CONFLICT/);
    await expect(
      mirror!.handle(
        env('residency.member.notification-prefs-changed.v1', {
          memberVersion: 2,
          notificationPrefs: { email: false, sms: false, push: true },
          previousNotificationPrefs: { email: true, sms: false, push: true },
        }) as never,
      ),
    ).rejects.toThrow(/VERSION_CONFLICT/);
  });
});
