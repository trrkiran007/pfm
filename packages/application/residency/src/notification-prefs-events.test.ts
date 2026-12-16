import type { OutboxEvent } from '@propsquare/application-kernel';
import type { Member } from '@propsquare/domain-residency';
import { describe, expect, it } from 'vitest';
import { memberCreatedEffects, memberNotificationPrefsChangedEffects } from './effects';
import { ResidencyEvents } from './events';
import type { ResidencyTx } from './ports';

/**
 * I7 slice 2 (OQ-329 expand step, MEM-01, MEM-08, COM-06): Communications owns the preferences and seeds them from
 * `residency.member.created.v1`; for one release `PATCH /me/profile` (and the staff member edit) keep accepting
 * `notificationPrefs`, and residency tells Communications through an additive event. Residency's own behaviour is unchanged.
 */
const TENANT = '0195f3a0-0000-7000-8000-000000000001';
const PROPERTY = '0195f3a0-0000-7000-8000-000000000003';
const MEMBER = '0195f3a0-0000-7000-8000-000000000009';

const member = (over: Partial<Member> = {}): Member => ({
  id: MEMBER,
  tenantId: TENANT,
  propertyId: PROPERTY,
  name: 'Asha Example',
  mobile: '+919000001234',
  email: null,
  preferredLanguage: 'en',
  notificationPrefs: { email: true, sms: false, push: true },
  memberNo: null,
  status: 'active',
  userId: null,
  version: 1,
  ...over,
});

function tx(): { tx: ResidencyTx; events: OutboxEvent[] } {
  const events: OutboxEvent[] = [];
  return {
    events,
    tx: {
      audit: { record: async () => undefined },
      outbox: { append: async (e: OutboxEvent) => void events.push(e) },
    } as unknown as ResidencyTx,
  };
}

const by = { actorUserId: null, actorKind: 'system' as const, meta: { requestId: 'r', ip: null, userAgent: null } };

describe('OQ-329 residency events for Communications preferences', () => {
  it('OQ-329: member.created.v1 carries the I2 notificationPrefs additively (the earlier fields unchanged)', async () => {
    const t = tx();
    await memberCreatedEffects(t.tx, member({ memberNo: 'M-1' }), by, 'subject');
    expect(t.events).toEqual([
      {
        type: ResidencyEvents.MemberCreated,
        tenantId: TENANT,
        propertyId: PROPERTY,
        aggregateId: MEMBER,
        payload: { memberNo: 'M-1', status: 'active', notificationPrefs: { email: true, sms: false, push: true } },
      },
    ]);
  });

  it('OQ-329: a changed flag writes residency.member.notification-prefs-changed.v1 with the member version, before and after', async () => {
    const t = tx();
    const before = member();
    const after = member({ version: 2, notificationPrefs: { email: false, sms: false, push: true } });
    await memberNotificationPrefsChangedEffects(t.tx, before, after);
    expect(ResidencyEvents.MemberNotificationPrefsChanged).toBe('residency.member.notification-prefs-changed.v1');
    expect(t.events).toEqual([
      {
        type: 'residency.member.notification-prefs-changed.v1',
        tenantId: TENANT,
        propertyId: PROPERTY,
        aggregateId: MEMBER,
        payload: {
          memberVersion: 2,
          notificationPrefs: { email: false, sms: false, push: true },
          previousNotificationPrefs: { email: true, sms: false, push: true },
        },
      },
    ]);
  });

  it('OQ-329: an edit that leaves the flags as they were writes no event', async () => {
    const t = tx();
    await memberNotificationPrefsChangedEffects(t.tx, member(), member({ version: 2, name: 'Asha E.' }));
    expect(t.events).toEqual([]);
  });
});

// ---- proposed (kills M61): append to packages/application/residency/src/notification-prefs-events.test.ts
describe('OQ-329 an sms or push only change is still published (proposed)', () => {
  it('OQ-329: a change of the sms flag alone writes residency.member.notification-prefs-changed.v1', async () => {
    const t = tx();
    const before = member();
    const after = member({
      version: 2,
      notificationPrefs: { ...before.notificationPrefs, sms: !before.notificationPrefs.sms },
    });
    await memberNotificationPrefsChangedEffects(t.tx, before, after);
    expect(t.events.map((e) => e.type)).toEqual(['residency.member.notification-prefs-changed.v1']);
  });
});
