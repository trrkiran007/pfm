import { unwrap } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import {
  brandingPrefix,
  createTenant,
  DEFAULT_TENANT_SETTINGS,
  tenantSettingsWithDefaults,
  updateTenantProfile,
  type NewTenantInput,
} from './tenant';

const TENANT_ID = '0193a1c2-7b4e-7c1d-9f00-0000000000a1';
const OTHER_TENANT = '0193a1c2-7b4e-7c1d-9f00-0000000000b2';
const PLAN_ID = '01936f00-0000-7000-8000-000000000101';

const input = (over: Partial<NewTenantInput> = {}): NewTenantInput => ({
  legalName: '  Demo Estates Pvt Ltd ',
  planId: PLAN_ID,
  country: 'IN',
  defaultCurrency: 'INR',
  defaultTimezone: 'Asia/Kolkata',
  billingContact: { name: ' Demo Billing ', email: 'Billing@Example.TEST', phone: '+919876543210' },
  ...over,
});

const fields = (r: { ok: boolean; error?: { details?: ReadonlyArray<Record<string, unknown>> } }) =>
  (r.error?.details ?? []).map((d) => d.field);

describe('ORG-01 createTenant', () => {
  it('ORG-01: Given valid input, When creating a tenant, Then it is active with defaults and normalised text', () => {
    const t = unwrap(createTenant(TENANT_ID, input()));
    expect(t).toMatchObject({
      id: TENANT_ID,
      legalName: 'Demo Estates Pvt Ltd',
      status: 'active',
      planId: PLAN_ID,
      version: 1,
      brandColour: null,
      logoKey: null,
      settings: DEFAULT_TENANT_SETTINGS,
    });
    expect(t.billingContact).toEqual({ name: 'Demo Billing', email: 'billing@example.test', phone: '+919876543210' });
  });

  it('ORG-01: invitation expiry defaults to 7 days and 2FA is optional (IAM-03, IAM-08)', () => {
    // A15 (R68): the defaults also carry the invitation issuance limits.
    expect(DEFAULT_TENANT_SETTINGS).toEqual({
      invitationExpiryDays: 7,
      mfaRequiredForStaff: false,
      invitationIssuesPerUserPerHour: 20,
      invitationIssuesPerTenantPerHour: 100,
    });
  });

  it('ORG-01: phone is optional on the billing contact', () => {
    const t = unwrap(createTenant(TENANT_ID, input({ billingContact: { name: 'A', email: 'a@b.test' } })));
    expect(t.billingContact.phone).toBeNull();
  });

  it.each([
    ['legalName', { legalName: '' }],
    ['legalName', { legalName: 'x'.repeat(201) }],
    ['country', { country: 'India' }],
    ['country', { country: 'in' }],
    ['defaultCurrency', { defaultCurrency: 'RUPEE' }],
    ['defaultTimezone', { defaultTimezone: 'Mars/Olympus' }],
    ['defaultTimezone', { defaultTimezone: '' }],
    ['billingContact.name', { billingContact: { name: '', email: 'a@b.test' } }],
    ['billingContact.email', { billingContact: { name: 'A', email: 'not-an-email' } }],
    ['billingContact.phone', { billingContact: { name: 'A', email: 'a@b.test', phone: '9876543210' } }],
  ])('ORG-01: invalid %s is rejected with VALIDATION_FAILED and the field named', (field, over) => {
    const r = createTenant(TENANT_ID, input(over as Partial<NewTenantInput>));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('VALIDATION_FAILED');
      expect(fields(r)).toContain(field);
    }
  });

  it('ORG-01: all problems are reported together, not one at a time', () => {
    const r = createTenant(TENANT_ID, input({ legalName: '', country: 'X', defaultCurrency: 'Y' }));
    expect(!r.ok && fields(r)).toEqual(expect.arrayContaining(['legalName', 'country', 'defaultCurrency']));
  });
});

describe('ORG-02 updateTenantProfile', () => {
  const base = () => unwrap(createTenant(TENANT_ID, input()));

  it('ORG-02: Given a valid patch, Then profile fields change and the version increments', () => {
    const t = unwrap(
      updateTenantProfile(base(), {
        legalName: ' New Name ',
        brandColour: '#1A2B3C',
        supportEmail: 'Support@Example.TEST',
        supportPhone: '+911234567890',
        taxNumber: '36AAAAA0000A1Z5',
        legalAddress: { line1: '1 Road', city: 'Hyderabad', state: 'TS', postalCode: '500001', country: 'IN' },
      }),
    );
    expect(t).toMatchObject({
      legalName: 'New Name',
      brandColour: '#1A2B3C',
      supportEmail: 'support@example.test',
      supportPhone: '+911234567890',
      taxNumber: '36AAAAA0000A1Z5',
      version: 2,
    });
    expect(t.legalAddress?.city).toBe('Hyderabad');
  });

  it('ORG-02: an empty patch only bumps the version', () => {
    const b = base();
    expect(unwrap(updateTenantProfile(b, {}))).toEqual({ ...b, version: 2 });
  });

  it('ORG-02: null clears optional fields', () => {
    const t1 = unwrap(updateTenantProfile(base(), { brandColour: '#000000', supportEmail: 'a@b.test' }));
    const t2 = unwrap(updateTenantProfile(t1, { brandColour: null, supportEmail: null }));
    expect(t2.brandColour).toBeNull();
    expect(t2.supportEmail).toBeNull();
  });

  it.each(['36AAAAA0000A1Z', '36aaaaa0000a1z5', '99AAAAA0000A0Z5', 'GSTIN'])(
    'ORG-02: invalid GSTIN %s is rejected',
    (g) => {
      const r = updateTenantProfile(base(), { taxNumber: g });
      expect(!r.ok && fields(r)).toContain('taxNumber');
    },
  );

  it.each(['red', '#12345', '#GGGGGG', '123456'])('ORG-02: invalid brand colour %s is rejected', (c) => {
    const r = updateTenantProfile(base(), { brandColour: c });
    expect(!r.ok && fields(r)).toContain('brandColour');
  });

  it('ORG-02: invalid support email, phone and address are rejected', () => {
    const r = updateTenantProfile(base(), {
      supportEmail: 'nope',
      supportPhone: '123',
      legalAddress: { line1: '', city: '', state: '', postalCode: '', country: 'India' },
    });
    expect(!r.ok && fields(r)).toEqual(
      expect.arrayContaining([
        'supportEmail',
        'supportPhone',
        'legalAddress.line1',
        'legalAddress.city',
        'legalAddress.state',
        'legalAddress.postalCode',
        'legalAddress.country',
      ]),
    );
  });

  it('ORG-02: logoKey must live under the tenant branding prefix (API-07)', () => {
    const t = base();
    const good = `${brandingPrefix(TENANT_ID)}0193a1c2-7b4e-7c1d-9f00-000000000001.png`;
    expect(unwrap(updateTenantProfile(t, { logoKey: good })).logoKey).toBe(good);
    for (const bad of [
      `${brandingPrefix(OTHER_TENANT)}x.png`,
      'tenants/other/branding/x.png',
      '../etc/passwd',
      `tenants/${TENANT_ID}/other/x.png`,
    ]) {
      const r = updateTenantProfile(t, { logoKey: bad });
      expect(!r.ok && fields(r), bad).toContain('logoKey');
    }
    const withLogo = unwrap(updateTenantProfile(t, { logoKey: good }));
    expect(unwrap(updateTenantProfile(withLogo, { logoKey: null })).logoKey).toBeNull();
  });

  it('ORG-02: brandingPrefix is UUID based and never contains a sequential number (ADR-0008)', () => {
    expect(brandingPrefix(TENANT_ID)).toBe(`tenants/${TENANT_ID}/branding/`);
  });

  it('ORG-02: billing contact is validated and normalised when patched', () => {
    const ok = unwrap(updateTenantProfile(base(), { billingContact: { name: 'N', email: 'X@Y.TEST' } }));
    expect(ok.billingContact).toEqual({ name: 'N', email: 'x@y.test', phone: null });
    const bad = updateTenantProfile(base(), { billingContact: { name: '', email: 'bad', phone: '1' } });
    expect(!bad.ok && fields(bad)).toEqual(
      expect.arrayContaining(['billingContact.name', 'billingContact.email', 'billingContact.phone']),
    );
  });

  it.each([0, -1, 91, 1.5, Number.NaN])('ORG-02/IAM-03: invitationExpiryDays %s is out of range', (days) => {
    const r = updateTenantProfile(base(), { settings: { invitationExpiryDays: days } });
    expect(!r.ok && fields(r)).toContain('settings.invitationExpiryDays');
  });

  it.each([1, 7, 30, 90])('IAM-03: invitationExpiryDays %s is accepted and merged with other settings', (days) => {
    const t = unwrap(updateTenantProfile(base(), { settings: { invitationExpiryDays: days } }));
    // A15 (R68): the settings carry the invitation issuance limits too (defaults 20 per user and 100 per tenant an hour).
    expect(t.settings).toEqual({
      invitationExpiryDays: days,
      mfaRequiredForStaff: false,
      invitationIssuesPerUserPerHour: 20,
      invitationIssuesPerTenantPerHour: 100,
    });
  });

  it('IAM-08: mfaRequiredForStaff must be boolean', () => {
    const bad = updateTenantProfile(base(), { settings: { mfaRequiredForStaff: 'yes' as never } });
    expect(!bad.ok && fields(bad)).toContain('settings.mfaRequiredForStaff');
    expect(
      unwrap(updateTenantProfile(base(), { settings: { mfaRequiredForStaff: true } })).settings.mfaRequiredForStaff,
    ).toBe(true);
  });

  it('ORG-02: legalName cannot be blanked', () => {
    const r = updateTenantProfile(base(), { legalName: '   ' });
    expect(!r.ok && fields(r)).toContain('legalName');
  });
});

describe('R68 / S-M1 the invitation issuance limits are tenant settings', () => {
  const base = () => unwrap(createTenant(TENANT_ID, input()));
  it('R68: the defaults are 20 per staff user and 100 per tenant an hour', () => {
    expect(DEFAULT_TENANT_SETTINGS).toMatchObject({
      invitationIssuesPerUserPerHour: 20,
      invitationIssuesPerTenantPerHour: 100,
    });
  });

  it('R68: settings stored before R68 read with the defaults; stored values win', () => {
    expect(tenantSettingsWithDefaults({ invitationExpiryDays: 3, mfaRequiredForStaff: true })).toEqual({
      invitationExpiryDays: 3,
      mfaRequiredForStaff: true,
      invitationIssuesPerUserPerHour: 20,
      invitationIssuesPerTenantPerHour: 100,
    });
    expect(
      tenantSettingsWithDefaults({ invitationExpiryDays: 3, invitationIssuesPerUserPerHour: 5 })
        .invitationIssuesPerUserPerHour,
    ).toBe(5);
  });

  it.each([0, -1, 1.5, 1001])('R68: a per-user limit of %s is refused (whole number 1 to 1000)', (n) => {
    const r = updateTenantProfile(base(), { settings: { invitationIssuesPerUserPerHour: n } });
    expect(!r.ok && fields(r)).toContain('settings.invitationIssuesPerUserPerHour');
  });

  it.each([0, 2.5, 10001])('R68: a per-tenant limit of %s is refused (whole number 1 to 10000)', (n) => {
    const r = updateTenantProfile(base(), { settings: { invitationIssuesPerTenantPerHour: n } });
    expect(!r.ok && fields(r)).toContain('settings.invitationIssuesPerTenantPerHour');
  });

  it('R68: valid limits are stored with the other settings', () => {
    const t = unwrap(
      updateTenantProfile(base(), {
        settings: { invitationIssuesPerUserPerHour: 5, invitationIssuesPerTenantPerHour: 500 },
      }),
    );
    expect(t.settings).toMatchObject({ invitationIssuesPerUserPerHour: 5, invitationIssuesPerTenantPerHour: 500 });
  });
});
