import { unwrap } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import {
  archiveProperty,
  createPropertyFromTemplate,
  PROPERTY_ARCHIVED,
  PropertyStateMachine,
  setModules,
  setTerminology,
  updateProperty,
  updateSettings,
  type NewPropertyInput,
} from './property';
import { MvpTemplateCodes, copyTemplateSettings, type PropertyTemplate, type TemplateSettings } from './template';
import { ModuleCodes, modulesFrom, moduleDependencyIssues } from './modules';

const TENANT = '0193a1c2-7b4e-7c1d-9f00-0000000000a1';
const PROP = '0193a1c2-7b4e-7c1d-9f00-0000000000c1';

const settings = (): TemplateSettings => ({
  modules: ['structure', 'parking', 'members', 'amenities', 'booking', 'billing'],
  hasUnits: true,
  billingBasis: 'per_unit',
  structureLevels: ['Phase', 'Tower'],
  unitTypes: ['Flat'],
  defaultChargeHeads: [{ name: 'Maintenance', taxRateBp: 1800, taxCode: null }],
  amenityCategories: ['Pool'],
  terminology: { unit: 'Flat', member: 'Resident' },
  notificationTypes: ['invoice_posted'],
  defaultRoles: ['TENANT_ADMIN', 'CONSUMER'],
});
const template = (over: Partial<PropertyTemplate> = {}): PropertyTemplate => ({
  id: '01936f00-0000-7000-8000-000000000201',
  code: 'RESIDENTIAL_COMMUNITY',
  version: 3,
  name: 'Residential Community',
  release: 'MVP',
  settings: settings(),
  ...over,
});
const input = (over: Partial<NewPropertyInput> = {}): NewPropertyInput => ({
  name: ' Green Meadows ',
  address: { line1: '1 Road', city: 'Hyderabad', state: 'TS', postalCode: '500001', country: 'IN' },
  timezone: 'Asia/Kolkata',
  currency: 'INR',
  ...over,
});
const make = (t = template()) => unwrap(createPropertyFromTemplate(PROP, TENANT, t, input()));
const fields = (r: { ok: boolean; error?: { details?: ReadonlyArray<Record<string, unknown>> } }) =>
  (r.error?.details ?? []).map((d) => d.field);

describe('ORG-03 createPropertyFromTemplate', () => {
  it('ORG-03: Given a template, When creating a property, Then settings, modules and terminology come from the template', () => {
    const p = make();
    expect(p).toMatchObject({
      id: PROP,
      tenantId: TENANT,
      name: 'Green Meadows',
      type: 'RESIDENTIAL_COMMUNITY',
      templateId: '01936f00-0000-7000-8000-000000000201',
      templateVersion: 3,
      status: 'active',
      version: 1,
      taxNumber: null,
    });
    expect(p.settings).toEqual(settings());
    expect(p.terminology).toEqual({ unit: 'Flat', member: 'Resident' });
    expect(p.modules).toEqual(modulesFrom(['structure', 'parking', 'members', 'amenities', 'booking', 'billing']));
    expect(p.modules.reports).toBe(false);
  });

  it('ORG-03: settings are COPIED, not linked: mutating the template afterwards does not change the property', () => {
    const t = template();
    const p = unwrap(createPropertyFromTemplate(PROP, TENANT, t, input()));
    // The template's data is readonly by type; mutate through a loose view to simulate a later edit.
    const live = t.settings as unknown as {
      modules: string[];
      defaultChargeHeads: Array<{ name: string }>;
      terminology: Record<string, string>;
      structureLevels: string[];
    };
    live.modules.push('reports');
    (live.defaultChargeHeads[0] as { name: string }).name = 'CHANGED';
    live.terminology.unit = 'CHANGED';
    live.structureLevels.length = 0;
    expect(p.settings.modules).not.toContain('reports');
    expect(p.settings.defaultChargeHeads[0]?.name).toBe('Maintenance');
    expect(p.terminology.unit).toBe('Flat');
    expect(p.settings.structureLevels).toEqual(['Phase', 'Tower']);
    expect(p.modules.reports).toBe(false);
  });

  it('ORG-03: editing the property terminology does not leak into the settings copy or the template', () => {
    const t = template();
    const p = unwrap(createPropertyFromTemplate(PROP, TENANT, t, input()));
    const q = unwrap(setTerminology(p, { unit: 'Apartment' }));
    expect(q.terminology.unit).toBe('Apartment');
    expect(t.settings.terminology.unit).toBe('Flat');
  });

  it('ORG-03: copyTemplateSettings shares no references with its source', () => {
    const s = settings();
    const c = copyTemplateSettings(s);
    expect(c).toEqual(s);
    expect(c.modules).not.toBe(s.modules);
    expect(c.defaultChargeHeads[0]).not.toBe(s.defaultChargeHeads[0]);
  });

  it('ORG-03: only MVP templates are available (Residential Community, Clubhouse/Gym)', () => {
    expect(MvpTemplateCodes).toEqual(['RESIDENTIAL_COMMUNITY', 'CLUBHOUSE_GYM']);
    expect(createPropertyFromTemplate(PROP, TENANT, template({ code: 'CLUBHOUSE_GYM' }), input()).ok).toBe(true);
    for (const code of ['COMMERCIAL_BUILDING', 'PUBLIC_MALL', 'ENTERTAINMENT_VENUE'] as const) {
      const r = createPropertyFromTemplate(PROP, TENANT, template({ code, release: 'R1' }), input());
      expect(r.ok, code).toBe(false);
      expect(!r.ok && fields(r)).toContain('templateCode');
    }
  });

  it('ORG-03: a valid GSTIN is stored', () => {
    const p = unwrap(createPropertyFromTemplate(PROP, TENANT, template(), input({ taxNumber: '36AAAAA0000A1Z5' })));
    expect(p.taxNumber).toBe('36AAAAA0000A1Z5');
  });

  it.each([
    ['name', { name: '' }],
    ['name', { name: 'x'.repeat(201) }],
    ['timezone', { timezone: 'Nowhere/City' }],
    ['currency', { currency: 'inr' }],
    ['taxNumber', { taxNumber: 'BAD' }],
    ['address.line1', { address: { line1: '', city: 'c', state: 's', postalCode: '1', country: 'IN' } }],
    ['address.country', { address: { line1: 'l', city: 'c', state: 's', postalCode: '1', country: 'IND' } }],
  ])('ORG-03: invalid %s is rejected', (field, over) => {
    const r = createPropertyFromTemplate(PROP, TENANT, template(), input(over as Partial<NewPropertyInput>));
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    expect(!r.ok && fields(r)).toContain(field);
  });
});

describe('ORG-03 updateProperty / updateSettings', () => {
  it('ORG-03: updateProperty patches fields and bumps the version', () => {
    const p = unwrap(updateProperty(make(), { name: ' Blue ', currency: 'USD', timezone: 'UTC', taxNumber: null }));
    expect(p).toMatchObject({ name: 'Blue', currency: 'USD', timezone: 'UTC', version: 2 });
  });

  it('ORG-03: updateProperty validates patched fields', () => {
    const r = updateProperty(make(), { name: '', timezone: 'x', currency: 'q', taxNumber: 'bad', address: undefined });
    expect(!r.ok && fields(r)).toEqual(expect.arrayContaining(['name', 'timezone', 'currency', 'taxNumber']));
  });

  it('ORG-03: updateSettings merges known keys only and refuses modules/terminology (own endpoints)', () => {
    const p = make();
    const q = unwrap(updateSettings(p, { billingBasis: 'per_member', hasUnits: false }));
    expect(q.settings).toMatchObject({ billingBasis: 'per_member', hasUnits: false, unitTypes: ['Flat'] });
    expect(q.version).toBe(2);
    const bad = updateSettings(p, { bogus: 1 } as never);
    expect(!bad.ok && fields(bad)).toContain('settings.bogus');
    const mods = updateSettings(p, { modules: [] });
    expect(!mods.ok && fields(mods)).toContain('settings');
    const term = updateSettings(p, { terminology: {} });
    expect(!term.ok && fields(term)).toContain('settings');
  });
});

describe('R14 m9 / OQ-340 notificationTypes is driven by the template, not client-writable', () => {
  it('R14 m9: updateSettings refuses notificationTypes (BRD COM: the types a property has are driven by its template and plan)', () => {
    const p = make();
    const r = updateSettings(p, { notificationTypes: ['announcement'] });
    expect(!r.ok && fields(r)).toContain('settings.notificationTypes');
    const mixed = updateSettings(p, { hasUnits: false, notificationTypes: [] });
    expect(mixed.ok).toBe(false);
  });
});

describe('ORG-04 setModules', () => {
  const base = () => make();

  it('ORG-04: enabling and disabling a module changes only that module and bumps the version', () => {
    const p = unwrap(setModules(base(), { reports: true, members: false }));
    expect(p.modules.reports).toBe(true);
    expect(p.modules.members).toBe(false);
    expect(p.modules.billing).toBe(true);
    expect(p.version).toBe(2);
  });

  it('ORG-04: booking requires amenities (enable)', () => {
    const p = unwrap(setModules(base(), { booking: false, amenities: false }));
    const r = setModules(p, { booking: true });
    expect(!r.ok && fields(r)).toContain('modules.booking');
    expect(!r.ok && r.error.details?.[0]).toMatchObject({ message: 'requires the amenities module' });
  });

  it('ORG-04: amenities cannot be disabled while booking stays enabled', () => {
    const r = setModules(base(), { amenities: false });
    expect(!r.ok && fields(r)).toContain('modules.booking');
  });

  it('ORG-04: parking requires structure; both can be switched off together', () => {
    const r = setModules(base(), { structure: false });
    expect(!r.ok && fields(r)).toContain('modules.parking');
    expect(setModules(base(), { structure: false, parking: false }).ok).toBe(true);
  });

  it('ORG-04: enabling both a module and its dependency in one patch is fine', () => {
    const off = unwrap(setModules(base(), { booking: false, amenities: false }));
    expect(setModules(off, { amenities: true, booking: true }).ok).toBe(true);
  });

  it('ORG-04: unknown modules and non-boolean values are rejected', () => {
    const r = setModules(base(), { nope: true, reports: 'yes' } as never);
    expect(!r.ok && fields(r)).toEqual(expect.arrayContaining(['modules.nope', 'modules.reports']));
  });

  it('ORG-04: moduleDependencyIssues is empty for a consistent state and lists every violation', () => {
    expect(moduleDependencyIssues(modulesFrom([...ModuleCodes]))).toEqual([]);
    expect(moduleDependencyIssues(modulesFrom(['parking', 'booking']))).toEqual([
      { module: 'parking', requires: 'structure' },
      { module: 'booking', requires: 'amenities' },
    ]);
  });
});

describe('ORG-07 archive', () => {
  it('ORG-07: archiving is one-way: active -> archived only', () => {
    expect(PropertyStateMachine.canTransition('active', 'archived')).toBe(true);
    expect(PropertyStateMachine.canTransition('archived', 'active')).toBe(false);
    expect(PropertyStateMachine.canTransition('archived', 'archived')).toBe(false);
  });

  it('ORG-07: archiveProperty marks the property archived and bumps the version', () => {
    const a = unwrap(archiveProperty(make()));
    expect(a).toMatchObject({ status: 'archived', version: 2 });
  });

  it('ORG-07: archiving twice is INVALID_STATE', () => {
    const a = unwrap(archiveProperty(make()));
    const r = archiveProperty(a);
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
  });

  it('ORG-07: an archived property is read-only: every mutation fails with PROPERTY_ARCHIVED', () => {
    const a = unwrap(archiveProperty(make()));
    const attempts = [
      updateProperty(a, { name: 'x' }),
      setModules(a, { reports: true }),
      setTerminology(a, { unit: 'x' }),
      updateSettings(a, { hasUnits: false }),
    ];
    for (const r of attempts) {
      expect(r.ok).toBe(false);
      expect(!r.ok && r.error.code).toBe(PROPERTY_ARCHIVED);
    }
  });
});
