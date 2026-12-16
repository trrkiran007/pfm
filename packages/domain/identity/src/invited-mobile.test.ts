import { describe, expect, it } from 'vitest';
import { attachInvitedMobile, newUser } from './user';

const at = new Date('2026-12-01T00:00:00Z');
const byEmail = () => newUser('u-1', { kind: 'email', value: 'member@example.test' }, 'Member', at);

describe('OQ-398 (R36) the member mobile attached on an email invitation', () => {
  it('OQ-398: a user without a mobile gains the member mobile as a login identifier, without a separate verification', () => {
    const next = attachInvitedMobile(byEmail(), '+919700000001', false);
    expect(next).toMatchObject({
      mobile: '+919700000001',
      mobileVerifiedAt: null,
      email: 'member@example.test',
      version: 2,
    });
  });
  it('OQ-398: nothing is attached when the mobile belongs to another user', () => {
    expect(attachInvitedMobile(byEmail(), '+919700000001', true)).toBeNull();
  });
  it('OQ-398: an existing mobile is never replaced, and the same mobile changes nothing', () => {
    const withMobile = { ...byEmail(), mobile: '+919700000002' };
    expect(attachInvitedMobile(withMobile, '+919700000001', false)).toBeNull();
    expect(attachInvitedMobile(withMobile, '+919700000002', false)).toBeNull();
  });
  it('OQ-398: no mobile, or one that is not E.164, attaches nothing', () => {
    expect(attachInvitedMobile(byEmail(), null, false)).toBeNull();
    expect(attachInvitedMobile(byEmail(), '9700000001', false)).toBeNull();
  });
});
