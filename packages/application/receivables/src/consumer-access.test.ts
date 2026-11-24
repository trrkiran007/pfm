import { describe, expect, it } from 'vitest';
import { canViewAccount, signedLinkExpiry, type ConsumerFacts, type VisibleAccount } from './consumer-access';

/** BR-ACC-02 / OQ-78: a consumer sees a unit's documents only while holding an active occupancy of that unit. */
const CURRENT_OCCUPANT: ConsumerFacts = { memberId: 'm-asha', activeUnitIds: new Set(['unit-101']) };
const FORMER_OCCUPANT: ConsumerFacts = { memberId: 'm-old', activeUnitIds: new Set() };
const MEMBER_OF_OTHER_UNIT: ConsumerFacts = { memberId: 'm-ravi', activeUnitIds: new Set(['unit-102']) };

const UNIT_ACCOUNT: VisibleAccount = { id: 'acc-101', unitId: 'unit-101', memberId: null };
const OWN_MEMBER_ACCOUNT: VisibleAccount = { id: 'acc-asha', unitId: null, memberId: 'm-asha' };
const OTHERS_MEMBER_ACCOUNT: VisibleAccount = { id: 'acc-ravi', unitId: null, memberId: 'm-ravi' };

describe('BR-ACC-02 consumer visibility matrix (OQ-78)', () => {
  it('BR-ACC-02: a current occupant sees the unit account and its earlier documents (visibility is by occupancy now)', () => {
    expect(canViewAccount(UNIT_ACCOUNT, CURRENT_OCCUPANT)).toBe(true);
  });

  it('BR-ACC-02: a former occupant sees nothing of the unit', () => {
    expect(canViewAccount(UNIT_ACCOUNT, FORMER_OCCUPANT)).toBe(false);
  });

  it('BR-ACC-02: a member of another unit does not see this unit', () => {
    expect(canViewAccount(UNIT_ACCOUNT, MEMBER_OF_OTHER_UNIT)).toBe(false);
  });

  it('BR-ACC-02: a consumer always sees their own member account, with or without an occupancy', () => {
    expect(canViewAccount(OWN_MEMBER_ACCOUNT, CURRENT_OCCUPANT)).toBe(true);
    const ashaFormerOccupant: ConsumerFacts = { memberId: 'm-asha', activeUnitIds: new Set() };
    expect(canViewAccount(OWN_MEMBER_ACCOUNT, ashaFormerOccupant)).toBe(true);
  });

  it('BR-ACC-02: a consumer never sees another member’s account', () => {
    expect(canViewAccount(OTHERS_MEMBER_ACCOUNT, CURRENT_OCCUPANT)).toBe(false);
    expect(canViewAccount(OTHERS_MEMBER_ACCOUNT, FORMER_OCCUPANT)).toBe(false);
  });

  it('BR-ACC-02: a user with no member in the property sees no member account, and only the units they occupy', () => {
    const noMember: ConsumerFacts = { memberId: null, activeUnitIds: new Set(['unit-101']) };
    expect(canViewAccount(OWN_MEMBER_ACCOUNT, noMember)).toBe(false);
    expect(canViewAccount(UNIT_ACCOUNT, noMember)).toBe(true);
  });

  it('BR-ACC-02: an account with neither a unit nor a member is never visible (fail closed)', () => {
    const orphan: VisibleAccount = { id: 'acc-x', unitId: null, memberId: null };
    expect(canViewAccount(orphan, CURRENT_OCCUPANT)).toBe(false);
  });
});

describe('API-07 signed links: expiry is honoured and bounded', () => {
  const NOW = new Date('2026-11-24T10:00:00Z');

  it('API-07: the link expires after the configured lifetime, measured from the injected clock', () => {
    const r = signedLinkExpiry(NOW, 300);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.toISOString()).toBe('2026-11-24T10:05:00.000Z');
  });

  it('API-07: a lifetime outside 60 to 900 seconds is refused (the stored setting cannot make links long-lived)', () => {
    expect(signedLinkExpiry(NOW, 59).ok).toBe(false);
    expect(signedLinkExpiry(NOW, 901).ok).toBe(false);
    expect(signedLinkExpiry(NOW, 60).ok).toBe(true);
    expect(signedLinkExpiry(NOW, 900).ok).toBe(true);
  });

  it('API-07: a non-integer or negative lifetime is refused', () => {
    expect(signedLinkExpiry(NOW, 300.5).ok).toBe(false);
    expect(signedLinkExpiry(NOW, -1).ok).toBe(false);
  });
});
