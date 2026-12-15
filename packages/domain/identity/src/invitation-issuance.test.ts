import { describe, expect, it } from 'vitest';
import {
  INVITATION_ISSUANCE_WINDOW_MS,
  decideInvitationIssuance,
  invitationIssuanceWindowStart,
} from './invitation-issuance';

const limits = { perUser: 20, perTenant: 100 };

describe('R68 / S-M1 the hourly limit on invitation issuance (per staff user and per tenant)', () => {
  it('R68: the 20th issuance by a user in the hour is allowed; the 21st is refused at user scope', () => {
    expect(decideInvitationIssuance({ byUser: 19, byTenant: 19 }, limits)).toBeNull();
    expect(decideInvitationIssuance({ byUser: 20, byTenant: 20 }, limits)).toEqual({ scope: 'user', limit: 20 });
  });

  it('R68: the 100th issuance in the tenant is allowed; the 101st is refused at tenant scope (whoever issues it)', () => {
    expect(decideInvitationIssuance({ byUser: 0, byTenant: 99 }, limits)).toBeNull();
    expect(decideInvitationIssuance({ byUser: 0, byTenant: 100 }, limits)).toEqual({ scope: 'tenant', limit: 100 });
  });

  it('R68: the tenant limit is reported first when both are reached; stored limits are what decide (configuration is data)', () => {
    expect(decideInvitationIssuance({ byUser: 20, byTenant: 100 }, limits)).toEqual({ scope: 'tenant', limit: 100 });
    expect(decideInvitationIssuance({ byUser: 2, byTenant: 2 }, { perUser: 2, perTenant: 5 })).toEqual({
      scope: 'user',
      limit: 2,
    });
  });

  it('R68: the window is the last hour before now (it rolls with the clock)', () => {
    expect(INVITATION_ISSUANCE_WINDOW_MS).toBe(3_600_000);
    expect(invitationIssuanceWindowStart(new Date('2026-12-16T10:30:00Z')).toISOString()).toBe(
      '2026-12-16T09:30:00.000Z',
    );
  });
});
