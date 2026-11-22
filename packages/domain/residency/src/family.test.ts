import { describe, expect, it } from 'vitest';
import {
  approveFamilyInvitation,
  createFamilyInvitation,
  rejectFamilyInvitation,
  resolveApprovalRequired,
} from './family';

const id = (n: number) => `0193a1c2-7b4e-7000-8000-${n.toString(16).padStart(12, '0')}`;
const scope = { id: id(1), tenantId: id(2), propertyId: id(3), unitId: id(4) };
const base = {
  invitedByMemberId: id(5),
  inviterIsPrimary: true,
  inviteeName: 'Meera',
  inviteeMobile: '+919812345679',
  inviteeEmail: null,
  flagEnabled: true,
  approvalRequired: true,
};

describe('MEM-07 family invitations', () => {
  it('MEM-07: the primary occupant can invite family; the invitation waits for approval by default', () => {
    const r = createFamilyInvitation(scope, base);
    expect(r.ok && r.value.status).toBe('pending');
  });

  it('MEM-07: with approval not required, the invitation is approved on creation', () => {
    const r = createFamilyInvitation(scope, { ...base, approvalRequired: false });
    expect(r.ok && r.value.status).toBe('approved');
  });

  it('MEM-07: when the flag is off the feature is not available', () => {
    const r = createFamilyInvitation(scope, { ...base, flagEnabled: false });
    expect(!r.ok && r.error.code).toBe('FEATURE_DISABLED');
  });

  it('MEM-07: only the primary occupant may invite', () => {
    const r = createFamilyInvitation(scope, { ...base, inviterIsPrimary: false });
    expect(!r.ok && r.error.code).toBe('FORBIDDEN');
  });

  it('MEM-07: the invitee needs a mobile or email', () => {
    expect(createFamilyInvitation(scope, { ...base, inviteeMobile: null, inviteeEmail: null }).ok).toBe(false);
  });

  it('MEM-07: staff approve or reject only pending invitations', () => {
    const r = createFamilyInvitation(scope, base);
    if (!r.ok) throw new Error('setup');
    expect(approveFamilyInvitation(r.value).ok).toBe(true);
    expect(rejectFamilyInvitation(r.value).ok).toBe(true);
    const approved = approveFamilyInvitation(r.value);
    if (!approved.ok) throw new Error('setup');
    expect(rejectFamilyInvitation(approved.value).ok).toBe(false);
  });

  it('MEM-07: approval required is a property setting that defaults to true', () => {
    expect(resolveApprovalRequired(undefined)).toBe(true);
    expect(resolveApprovalRequired(null)).toBe(true);
    expect(resolveApprovalRequired(false)).toBe(false);
  });
});
