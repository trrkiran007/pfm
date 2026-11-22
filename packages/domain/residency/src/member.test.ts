import { describe, expect, it } from 'vitest';
import { createMember, MEMBER_STATUS, transitionMemberStatus, updateMemberProfile, type Member } from './member';

const id = (n: number) => `0193a1c2-7b4e-7000-8000-${n.toString(16).padStart(12, '0')}`;
const scope = { id: id(1), tenantId: id(2), propertyId: id(3) };
const base = {
  name: 'Asha Rao',
  mobile: '+919812345678',
  email: null,
  preferredLanguage: 'en',
  notificationPrefs: { email: true, sms: false, push: true },
};

function member(overrides: Partial<Member> = {}): Member {
  const r = createMember(scope, { ...base, memberNo: null }, { propertyHasUnits: true });
  if (!r.ok) throw new Error(r.error.message);
  return { ...r.value, ...overrides };
}

describe('MEM-01 member fields', () => {
  it('MEM-01: a member has a name, a mobile or an email, a language and notification preferences', () => {
    const r = createMember(scope, base, { propertyHasUnits: true });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.status).toBe('invited');
      expect(r.value.mobile).toBe('+919812345678');
      expect(r.value.notificationPrefs).toEqual({ email: true, sms: false, push: true });
    }
  });

  it('MEM-01: at least one of mobile or email is required', () => {
    const r = createMember(scope, { ...base, mobile: null, email: null }, { propertyHasUnits: true });
    expect(r.ok).toBe(false);
  });

  it('MEM-01: mobile must be E.164 and email is lower-cased and must look like an address', () => {
    expect(createMember(scope, { ...base, mobile: '98123' }, { propertyHasUnits: true }).ok).toBe(false);
    const r = createMember(scope, { ...base, mobile: null, email: '  Asha@Example.COM ' }, { propertyHasUnits: true });
    expect(r.ok && r.value.email).toBe('asha@example.com');
    expect(createMember(scope, { ...base, mobile: null, email: 'not-an-email' }, { propertyHasUnits: true }).ok).toBe(
      false,
    );
  });

  it('MEM-01: name is required, and the language must be a short language tag', () => {
    expect(createMember(scope, { ...base, name: '   ' }, { propertyHasUnits: true }).ok).toBe(false);
    expect(createMember(scope, { ...base, preferredLanguage: 'english!' }, { propertyHasUnits: true }).ok).toBe(false);
  });
});

describe('MEM-04 members in properties without units', () => {
  it('MEM-04: a member number is required when the property has no units', () => {
    expect(createMember(scope, base, { propertyHasUnits: false }).ok).toBe(false);
    const r = createMember(scope, { ...base, memberNo: 'CH-0007' }, { propertyHasUnits: false });
    expect(r.ok && r.value.memberNo).toBe('CH-0007');
  });

  it('MEM-04: member numbers are limited to 20 characters of letters, digits, dash or slash', () => {
    expect(createMember(scope, { ...base, memberNo: 'bad no!' }, { propertyHasUnits: false }).ok).toBe(false);
    expect(createMember(scope, { ...base, memberNo: 'X'.repeat(21) }, { propertyHasUnits: false }).ok).toBe(false);
  });
});

describe('MEM-09 member status machine', () => {
  it('MEM-09: invited → active ↔ suspended, and any state → archived', () => {
    const m = member();
    const active = transitionMemberStatus(m, 'active');
    expect(active.ok && active.value.status).toBe('active');
    const suspended = transitionMemberStatus({ ...m, status: 'active' }, 'suspended');
    expect(suspended.ok).toBe(true);
    expect(transitionMemberStatus({ ...m, status: 'suspended' }, 'active').ok).toBe(true);
    expect(transitionMemberStatus(m, 'archived').ok).toBe(true);
    expect(transitionMemberStatus({ ...m, status: 'active' }, 'archived').ok).toBe(true);
    expect(transitionMemberStatus({ ...m, status: 'suspended' }, 'archived').ok).toBe(true);
  });

  it('MEM-09: illegal moves return INVALID_STATE (409)', () => {
    const m = member();
    const r = transitionMemberStatus(m, 'suspended');
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
    const archived = { ...m, status: 'archived' as const };
    expect(transitionMemberStatus(archived, 'active').ok).toBe(false);
    expect(transitionMemberStatus({ ...m, status: 'active' }, 'invited').ok).toBe(false);
  });

  it('MEM-09: the status list is exactly the four documented states', () => {
    expect([...MEMBER_STATUS]).toEqual(['invited', 'active', 'suspended', 'archived']);
  });
});

describe('BR-ACC-04 archive, never delete', () => {
  it('BR-ACC-04: an archived member cannot be edited', () => {
    const archived = { ...member(), status: 'archived' as const };
    const r = updateMemberProfile(archived, { name: 'New Name' });
    expect(r.ok).toBe(false);
  });
});

describe('MEM-08 profile edits', () => {
  it('MEM-08: a consumer can change their name, language, and notification preferences', () => {
    const r = updateMemberProfile(member(), {
      preferredLanguage: 'hi',
      notificationPrefs: { email: false, sms: true, push: true },
    });
    expect(r.ok && r.value.preferredLanguage).toBe('hi');
    expect(r.ok && r.value.notificationPrefs.sms).toBe(true);
  });

  it('MEM-08: editing cannot clear both contact channels', () => {
    expect(updateMemberProfile(member(), { mobile: null, email: null }).ok).toBe(false);
  });
});
