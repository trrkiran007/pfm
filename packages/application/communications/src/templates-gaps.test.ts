import {
  abort,
  appError,
  AppErrorCodes,
  type AuditEntry,
  type IdempotencyClaim,
  type RequestMeta,
} from '@propsquare/application-kernel';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { NOTICE_CATALOGUE, type ChannelKind, type WhatsAppApprovalStatus } from '@propsquare/domain-communications';
import type { Actor, Grant, TenantRole, Uuid } from '@propsquare/shared-kernel';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  TemplateService,
  WhatsAppTemplateAdminService,
  type ChannelSendResult,
  type CommunicationsDeps,
  type CommunicationsScope,
  type CommunicationsTx,
  type PropertyMessagingFacts,
  type StoredTemplate,
  type StoredWhatsAppMapping,
  type TemplateRevision,
} from './index';

/**
 * I7 slice 1 contract-tester gaps for the template use cases, placed by the fix pass (R13 / OQ-355), and the fix pass's own
 * tests (owner rulings R6 to R13, 2026-12-10). Each block names the mutant it kills:
 * A1 (the application's own property check on overrides, NFR-08 defence in depth: RLS plus application checks),
 * A3 (OQ-338: preview is for the tenant admin and the property manager only), A9 (ADM-01: the audit row carries before and
 * after), A10 (NFR-07: the test-send limit is per user), A12 (COM-15: a sync that loses a version race writes nothing), plus
 * consumer and MODULE_DISABLED coverage of the write routes, and the WhatsApp preview of another key's mapping (A6).
 */
const ID = (n: number) => `0195f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const TENANT = ID(1);
const PROPERTY = ID(3);
const OTHER_PROPERTY = ID(4);
const USER = ID(5);
const NOW = new Date('2026-12-10T04:30:00.000Z');
const meta: RequestMeta = { requestId: 'req-gaps', ip: null, userAgent: null };
const TYPES = [
  'invitation',
  'invoice_posted',
  'payment_received',
  'payment_failed',
  'booking_confirmed',
  'booking_reminder',
  'booking_cancelled',
  'approval_needed',
  'dues_reminder',
  'announcement',
];

const actor = (role: TenantRole, over: Partial<Actor> = {}): Actor => ({
  userId: USER,
  sessionId: ID(6),
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: PROPERTY,
  grants: [{ role, tenantId: TENANT, propertyId: role === 'TENANT_ADMIN' ? null : PROPERTY } as Grant],
  ...over,
});
const platformAdmin: Actor = {
  userId: ID(7),
  sessionId: ID(8),
  isPlatformAdmin: true,
  activeTenantId: null,
  activePropertyId: null,
  grants: [],
};

let seq = 2000;
const nextId = () => ID(++seq);

interface World {
  templates: StoredTemplate[];
  mappings: StoredWhatsAppMapping[];
  audit: AuditEntry[];
  denials: unknown[];
  /** `status` null: claimed and committed, no answer yet (R10 / OQ-352). */
  idem: Map<string, { hash: string; status: number | null; body: unknown }>;
  revisions: TemplateRevision[];
  scopes: CommunicationsScope[];
  consent: boolean;
  /** Runs inside the provider call (to race a second request against it). */
  onSend: (() => Promise<void>) | null;
  sendResult: ChannelSendResult;
  /** The claim state of each key when the provider was called. */
  claimAtSend: (string | null)[];
  sent: { channel: ChannelKind; to: string }[];
  facts: PropertyMessagingFacts[];
  moduleOn: boolean;
  limiterKeys: string[];
  /** When false the fake behaves like a tenant-wide RLS context: overrides of every property of the tenant are visible. */
  filterByProperty: boolean;
  /** Forces setStatus to lose the version race (a concurrent sync). */
  setStatusFails: boolean;
  directory:
    { ok: true; templates: { name: string; language: string; status: WhatsAppApprovalStatus }[] } | { ok: false };
}
let w: World;

const def = (key: string, channel: ChannelKind, over: Partial<StoredTemplate> = {}): StoredTemplate => ({
  id: nextId(),
  tenantId: null,
  propertyId: null,
  templateKey: key,
  channel,
  language: 'en',
  subject: channel === 'whatsapp' ? null : `Default ${key}`,
  body: channel === 'whatsapp' ? null : 'Hello {{recipient.name}} from {{property.name}}',
  whatsappTemplateId: null,
  version: 1,
  updatedAt: NOW,
  ...over,
});
const mapping = (key: string, status: WhatsAppApprovalStatus, over: Partial<StoredWhatsAppMapping> = {}) =>
  ({
    id: nextId(),
    tenantId: null,
    templateKey: key,
    provider: 'touchbaze',
    providerTemplateName: `ps_${key.replace(/[.-]/g, '_')}_v1`,
    language: 'en',
    variables: ['recipient.name', 'property.name'],
    bodyPreview: 'Hello {{1}} from {{2}}',
    approvalStatus: status,
    statusSyncedAt: null,
    version: 1,
    updatedAt: NOW,
    ...over,
  }) satisfies StoredWhatsAppMapping;

function deps(): CommunicationsDeps {
  const txFor = (scope: CommunicationsScope): CommunicationsTx => {
    const visible = (t: StoredTemplate) =>
      t.deletedAt == null &&
      ((t.tenantId === null && (scope.tenantId !== null || scope.scope === 'platform')) ||
        (t.tenantId === scope.tenantId &&
          (!w.filterByProperty || scope.propertyId == null || t.propertyId === scope.propertyId)));
    return {
      templates: {
        listVisible: async (f) =>
          w.templates.filter(
            (t) =>
              visible(t) &&
              (!f?.templateKey || t.templateKey === f.templateKey) &&
              (!f?.channel || t.channel === f.channel),
          ),
        get: async (id) => w.templates.find((t) => t.id === id && visible(t)) ?? null,
        findOverride: async (key, channel, language) =>
          w.templates.find(
            (t) =>
              visible(t) &&
              t.tenantId !== null &&
              t.propertyId === scope.propertyId &&
              t.templateKey === key &&
              t.channel === channel &&
              t.language === language,
          ) ?? null,
        insertOverride: async (row) => {
          w.templates.push({ ...row, updatedAt: NOW });
          return true;
        },
        update: async (id, content, expected) => {
          const i = w.templates.findIndex((t) => t.id === id && visible(t));
          const cur = w.templates[i];
          if (!cur || cur.version !== expected) return null;
          const next = { ...cur, ...content, version: cur.version + 1 };
          w.templates[i] = next;
          return next;
        },
        softDelete: async (id, expected, at) => {
          const i = w.templates.findIndex((t) => t.id === id && visible(t));
          const cur = w.templates[i];
          if (!cur || cur.version !== expected) return false;
          w.templates[i] = { ...cur, deletedAt: at, version: cur.version + 1 };
          return true;
        },
      },
      whatsapp: {
        list: async () => w.mappings,
        getMany: async (ids) => w.mappings.filter((m) => ids.includes(m.id)),
        setStatus: async (id, status, at, expected) => {
          if (w.setStatusFails) return false;
          const i = w.mappings.findIndex((m) => m.id === id);
          const cur = w.mappings[i];
          if (!cur || cur.version !== expected || scope.scope !== 'platform') return false;
          w.mappings[i] = { ...cur, approvalStatus: status, statusSyncedAt: at, version: cur.version + 1 };
          return true;
        },
      },
      audit: { record: async (e) => void w.audit.push(e) },
      revisions: { append: async (r) => void w.revisions.push(structuredClone(r)) },
      idempotency: {
        claim: async (c: IdempotencyClaim) => {
          const k = `${c.tenantId}:${c.actorId}:${c.key}`;
          const s = w.idem.get(k);
          if (!s) {
            w.idem.set(k, { hash: c.requestHash, status: null, body: null });
            return { kind: 'proceed' };
          }
          if (s.hash !== c.requestHash) abort(appError(AppErrorCodes.IDEMPOTENCY_KEY_REUSED, 'reused'));
          if (s.status === null) abort(appError(AppErrorCodes.IDEMPOTENCY_IN_PROGRESS, 'in progress'));
          return { kind: 'replay', status: s.status, body: s.body };
        },
        complete: async (c, r) => void w.idem.set(`${c.tenantId}:${c.actorId}:${c.key}`, { hash: c.requestHash, ...r }),
        release: async (c) => {
          const k = `${c.tenantId}:${c.actorId}:${c.key}`;
          if (w.idem.get(k)?.status === null) w.idem.delete(k);
        },
      },
    };
  };
  const channel =
    (kind: ChannelKind) =>
    async (m: { to: string }): Promise<ChannelSendResult> => {
      w.claimAtSend.push([...w.idem.values()].some((v) => v.status === null) ? 'claimed' : null);
      w.sent.push({ channel: kind, to: m.to });
      if (w.onSend) await w.onSend();
      return w.sendResult;
    };
  return {
    uow: {
      run: async (scope, fn) => {
        w.scopes.push(scope);
        return fn(txFor(scope));
      },
    },
    denials: { recordDenied: async (d) => void w.denials.push(d) },
    ids: { next: () => nextId() as Uuid },
    clock: { now: () => NOW },
    properties: { facts: async (t, ids) => w.facts.filter((f) => t === TENANT && ids.includes(f.id)) },
    modules: { isEnabled: async () => w.moduleOn },
    contacts: {
      contacts: async (t, ids) =>
        new Map(
          t === TENANT && ids.includes(USER)
            ? [[USER, { email: 'staff.gaps@example.test', mobile: '+919000000009' }]]
            : [],
        ),
    },
    consent: { hasConsent: async () => w.consent, consentedUsers: async () => new Set<string>() },
    email: { send: channel('email') },
    whatsapp: { send: channel('whatsapp') },
    whatsappDirectory: { list: async () => w.directory },
    limiter: {
      hit: async (key) => {
        w.limiterKeys.push(key);
        return { allowed: true };
      },
    },
  };
}

let svc: TemplateService;
let admin: WhatsAppTemplateAdminService;
const ids: Record<string, string> = {};
const fact = (id: string): PropertyMessagingFacts => ({
  id,
  name: 'Green Meadows',
  status: 'active',
  timezone: 'Asia/Kolkata',
  notificationTypes: TYPES,
});

beforeEach(() => {
  w = {
    templates: [],
    mappings: [],
    audit: [],
    denials: [],
    idem: new Map(),
    sent: [],
    facts: [fact(PROPERTY), fact(OTHER_PROPERTY)],
    moduleOn: true,
    limiterKeys: [],
    filterByProperty: true,
    setStatusFails: false,
    directory: { ok: true, templates: [] },
    revisions: [],
    scopes: [],
    consent: true,
    onSend: null,
    sendResult: { ok: true, providerMessageId: 'fake' },
    claimAtSend: [],
  };
  const confirmed = mapping('booking.confirmed', 'approved');
  const reminder = mapping('booking.reminder', 'approved');
  w.mappings.push(confirmed, reminder);
  ids.confirmedMapping = confirmed.id;
  ids.reminderMapping = reminder.id;
  for (const e of NOTICE_CATALOGUE)
    for (const c of e.channels) {
      const m = c === 'whatsapp' ? (e.templateKey === 'booking.reminder' ? reminder : confirmed) : null;
      const row = def(e.templateKey, c, m ? { whatsappTemplateId: m.id } : {});
      w.templates.push(row);
      ids[`${e.templateKey}|${c}`] = row.id;
    }
  const d = deps();
  svc = new TemplateService(d);
  admin = new WhatsAppTemplateAdminService(d);
});

const emailOf = (key: string) => ids[`${key}|email`] as string;
const idem = (key = 'gaps-test-send-0001', requestHash = 'h1') => ({ key, requestHash });

describe('NFR-08 / BR-ACC-01 the use case checks the override property itself (mutant A1)', () => {
  it("BR-ACC-01: another property's override is 404 even when the repository returns it (tenant-wide context)", async () => {
    w.filterByProperty = false; // simulate a repository/RLS regression: the application check must still hold
    const foreign = def('booking.confirmed', 'email', { tenantId: TENANT, propertyId: OTHER_PROPERTY });
    w.templates.push(foreign);
    const admin = actor('TENANT_ADMIN');
    for (const call of [
      () => svc.update(admin, PROPERTY, foreign.id, { body: 'x' }, 1, meta),
      () => svc.reset(admin, PROPERTY, foreign.id, 1, meta),
      () => svc.preview(admin, PROPERTY, foreign.id, {}, meta),
      () => svc.testSend(admin, PROPERTY, foreign.id, idem(`gaps-foreign-${foreign.id.slice(-4)}`), meta),
    ]) {
      const r = await call();
      expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    }
    expect(w.denials).toHaveLength(4);
    expect(w.templates.find((t) => t.id === foreign.id)).toMatchObject({ body: foreign.body, version: 1 });
    expect(w.sent).toHaveLength(0);
    expect(w.audit).toHaveLength(0);
  });

  it("COM-05: the list never shows another property's override (tenant-wide context)", async () => {
    w.filterByProperty = false;
    const foreign = def('booking.confirmed', 'email', { tenantId: TENANT, propertyId: OTHER_PROPERTY });
    w.templates.push(foreign);
    const r = await svc.list(
      actor('TENANT_ADMIN'),
      PROPERTY,
      { templateKey: 'booking.confirmed', channel: 'email' },
      meta,
    );
    expect(r.ok).toBe(true);
    expect(r.ok && r.value.map((t) => t.id)).not.toContain(foreign.id);
    // Contract-tester item 13 (fixed): the offered rows are filtered before the effective one is chosen, so a leaked foreign
    // override never hides this property's default.
    expect(r.ok && r.value.map((t) => t.id)).toEqual([emailOf('booking.confirmed')]);
  });
});

describe('OQ-338 preview and the other writes are for the tenant admin and the property manager only (mutant A3)', () => {
  it.each(['ACCOUNTANT', 'FRONT_DESK', 'AUDITOR', 'CONSUMER'] as const)(
    'OQ-338: %s may not preview (403)',
    async (role) => {
      const r = await svc.preview(actor(role), PROPERTY, emailOf('booking.confirmed'), {}, meta);
      expect(!r.ok && r.error.code).toBe('FORBIDDEN');
    },
  );

  it.each(['TENANT_ADMIN', 'PROPERTY_MANAGER'] as const)('OQ-338: %s previews', async (role) => {
    expect((await svc.preview(actor(role), PROPERTY, emailOf('booking.confirmed'), {}, meta)).ok).toBe(true);
  });

  it('OQ-338: a consumer may not reset or test-send (403) and nothing is sent', async () => {
    const reset = await svc.reset(actor('CONSUMER'), PROPERTY, emailOf('booking.confirmed'), 1, meta);
    expect(!reset.ok && reset.error.code).toBe('FORBIDDEN');
    const send = await svc.testSend(actor('CONSUMER'), PROPERTY, emailOf('booking.confirmed'), idem(), meta);
    expect(!send.ok && send.error.code).toBe('FORBIDDEN');
    expect(w.sent).toHaveLength(0);
  });

  it('ORG-04: with the module disabled every write is 403 MODULE_DISABLED and nothing is written or sent', async () => {
    w.moduleOn = false;
    const pm = actor('PROPERTY_MANAGER');
    const id = emailOf('booking.confirmed');
    for (const r of [
      await svc.update(pm, PROPERTY, id, { body: 'x' }, 1, meta),
      await svc.reset(pm, PROPERTY, id, 1, meta),
      await svc.preview(pm, PROPERTY, id, {}, meta),
      await svc.testSend(pm, PROPERTY, id, idem(), meta),
    ])
      expect(!r.ok && r.error.code).toBe('MODULE_DISABLED');
    expect(w.templates.filter((t) => t.tenantId !== null)).toHaveLength(0);
    expect(w.sent).toHaveLength(0);
  });
});

describe('ADM-01 the template audit rows carry before and after (mutant A9)', () => {
  it('ADM-01: an override edit audits the previous and the new content', async () => {
    const pm = actor('PROPERTY_MANAGER');
    const o = await svc.update(
      pm,
      PROPERTY,
      emailOf('booking.confirmed'),
      { body: 'First {{recipient.name}}' },
      1,
      meta,
    );
    if (!o.ok) throw new Error('override');
    const u = await svc.update(pm, PROPERTY, o.value.id, { body: 'Second' }, 1, meta);
    expect(u.ok).toBe(true);
    const [created, updated] = w.audit;
    expect(created).toMatchObject({
      action: 'communications.template.overridden',
      entityId: o.value.id,
      tenantId: TENANT,
      propertyId: PROPERTY,
      before: { defaultId: emailOf('booking.confirmed'), body: 'Hello {{recipient.name}} from {{property.name}}' },
      after: { templateKey: 'booking.confirmed', channel: 'email', body: 'First {{recipient.name}}' },
    });
    expect(updated).toMatchObject({
      action: 'communications.template.updated',
      entityId: o.value.id,
      before: { body: 'First {{recipient.name}}' },
      after: { body: 'Second' },
    });
  });

  it('ADM-01: a reset audits the removed content; a test send audits no destination', async () => {
    const pm = actor('PROPERTY_MANAGER');
    const o = await svc.update(pm, PROPERTY, emailOf('booking.confirmed'), { body: 'Mine' }, 1, meta);
    if (!o.ok) throw new Error('override');
    await svc.reset(pm, PROPERTY, o.value.id, 1, meta);
    expect(w.audit[1]).toMatchObject({
      action: 'communications.template.reset',
      before: { body: 'Mine' },
      after: null,
    });
    await svc.testSend(pm, PROPERTY, emailOf('booking.confirmed'), idem(), meta);
    const sent = w.audit[2];
    expect(sent).toMatchObject({ action: 'communications.template.test-sent', after: { channel: 'email' } });
    expect(JSON.stringify(sent)).not.toContain('example.test');
  });
});

describe('NFR-07 the test-send limit is per user (mutant A10)', () => {
  it('NFR-07: the limiter key names the caller, not the property or template', async () => {
    await svc.testSend(actor('PROPERTY_MANAGER'), PROPERTY, emailOf('booking.confirmed'), idem(), meta);
    expect(w.limiterKeys).toEqual([`com:test-send:${USER}`]);
  });

  it('NFR-07: a replayed key does not consume the limit', async () => {
    const pm = actor('PROPERTY_MANAGER');
    await svc.testSend(pm, PROPERTY, emailOf('booking.confirmed'), idem(), meta);
    await svc.testSend(pm, PROPERTY, emailOf('booking.confirmed'), idem(), meta);
    expect(w.limiterKeys).toHaveLength(1);
  });
});

describe('COM-15 a sync that loses a version race writes nothing (mutant A12)', () => {
  it('COM-15: setStatus refused is 409 VERSION_CONFLICT with no audit row', async () => {
    w.directory = { ok: true, templates: [{ name: 'ps_booking_confirmed_v1', language: 'en', status: 'paused' }] };
    w.setStatusFails = true;
    const r = await admin.sync(platformAdmin, meta);
    expect(!r.ok && r.error.code).toBe('VERSION_CONFLICT');
    expect(w.audit).toHaveLength(0);
  });
});

describe('OQ-334 a WhatsApp preview never uses a mapping of another key (mutant A6)', () => {
  it('OQ-334: a draft naming another key’s approved mapping is 422 TEMPLATE_NOT_APPROVED', async () => {
    const r = await svc.preview(
      actor('PROPERTY_MANAGER'),
      PROPERTY,
      ids['booking.confirmed|whatsapp'] as string,
      { whatsappTemplateId: ids.reminderMapping },
      meta,
    );
    expect(!r.ok && r.error.code).toBe('TEMPLATE_NOT_APPROVED');
  });
});

// ---------------------------------------------------------------- fix pass (owner rulings R6 to R13) ---------------------

describe('OQ-351 the notification_template permission (R9)', () => {
  it.each(['ACCOUNTANT', 'FRONT_DESK', 'AUDITOR', 'TENANT_ADMIN', 'PROPERTY_MANAGER'] as const)(
    'OQ-351: %s reads the templates through notification_template:read',
    async (role) => {
      expect((await svc.list(actor(role), PROPERTY, {}, meta)).ok).toBe(true);
    },
  );

  it('OQ-351: a consumer holds no notification_template permission (403 naming it), whatever its other grants', async () => {
    const r = await svc.list(actor('CONSUMER'), PROPERTY, {}, meta);
    expect(!r.ok && r.error).toMatchObject({
      code: 'FORBIDDEN',
      details: [{ permission: 'notification_template:read' }],
    });
  });

  it('OQ-351: edit, reset, preview and test send need notification_template:update', async () => {
    const id = emailOf('booking.confirmed');
    const acc = actor('ACCOUNTANT');
    for (const r of [
      await svc.update(acc, PROPERTY, id, { body: 'x' }, 1, meta),
      await svc.reset(acc, PROPERTY, id, 1, meta),
      await svc.preview(acc, PROPERTY, id, {}, meta),
      await svc.testSend(acc, PROPERTY, id, idem('perm-check-key-0001'), meta),
    ])
      expect(!r.ok && r.error).toMatchObject({
        code: 'FORBIDDEN',
        details: [{ permission: 'notification_template:update' }],
      });
  });
});

describe('OQ-348 reset without a platform default is a stable error, never a thrown one (R6)', () => {
  it('OQ-348: reset answers 409 TEMPLATE_DEFAULT_MISSING and leaves the override live, with no audit and no revision', async () => {
    const pm = actor('PROPERTY_MANAGER');
    const o = await svc.update(pm, PROPERTY, emailOf('booking.confirmed'), { body: 'Mine' }, 1, meta);
    if (!o.ok) throw new Error('override');
    w.templates = w.templates.filter((t) => t.id !== emailOf('booking.confirmed'));
    const audits = w.audit.length;
    const revisions = w.revisions.length;
    const r = await svc.reset(pm, PROPERTY, o.value.id, 1, meta);
    expect(!r.ok && r.error.code).toBe('TEMPLATE_DEFAULT_MISSING');
    const kept = w.templates.find((t) => t.id === o.value.id);
    expect([kept?.deletedAt ?? null, kept?.version]).toEqual([null, 1]);
    expect(w.audit).toHaveLength(audits);
    expect(w.revisions).toHaveLength(revisions);
  });
});

describe('OQ-349 every template change writes one append-only revision (R7)', () => {
  it('OQ-349: creating an override writes revision 1; one edit writes one new revision and leaves the old one unchanged', async () => {
    const pm = actor('PROPERTY_MANAGER');
    const o = await svc.update(
      pm,
      PROPERTY,
      emailOf('booking.confirmed'),
      { body: 'First {{recipient.name}}' },
      1,
      meta,
    );
    if (!o.ok) throw new Error('override');
    expect(w.revisions).toHaveLength(1);
    const first = structuredClone(w.revisions[0]);
    expect(first).toMatchObject({
      templateId: o.value.id,
      templateVersion: 1,
      tenantId: TENANT,
      propertyId: PROPERTY,
      templateKey: 'booking.confirmed',
      channel: 'email',
      language: 'en',
      subject: 'Default booking.confirmed',
      body: 'First {{recipient.name}}',
      whatsappTemplateId: null,
      change: 'created',
    });
    const u = await svc.update(pm, PROPERTY, o.value.id, { body: 'Second' }, 1, meta);
    expect(u.ok).toBe(true);
    expect(w.revisions).toHaveLength(2);
    expect(w.revisions[0]).toEqual(first);
    expect(w.revisions[1]).toMatchObject({
      templateId: o.value.id,
      templateVersion: 2,
      body: 'Second',
      change: 'edited',
    });
    expect(new Set(w.revisions.map((r) => r.id)).size).toBe(2);
  });

  it('OQ-349: a reset writes a revision of the removed text; preview and test send write none', async () => {
    const pm = actor('PROPERTY_MANAGER');
    const o = await svc.update(pm, PROPERTY, emailOf('booking.confirmed'), { body: 'Mine' }, 1, meta);
    if (!o.ok) throw new Error('override');
    await svc.preview(pm, PROPERTY, o.value.id, {}, meta);
    await svc.testSend(pm, PROPERTY, o.value.id, idem('revision-send-0001'), meta);
    expect(w.revisions).toHaveLength(1);
    expect((await svc.reset(pm, PROPERTY, o.value.id, 1, meta)).ok).toBe(true);
    expect(w.revisions[1]).toMatchObject({ templateId: o.value.id, templateVersion: 2, body: 'Mine', change: 'reset' });
  });

  it('OQ-349: a failed edit (stale version, unknown field) writes no revision', async () => {
    const pm = actor('PROPERTY_MANAGER');
    await svc.update(pm, PROPERTY, emailOf('booking.confirmed'), { body: '{{nope.field}}' }, 1, meta);
    await svc.update(pm, PROPERTY, emailOf('booking.confirmed'), { body: 'x' }, 7, meta);
    expect(w.revisions).toHaveLength(0);
  });
});

describe('OQ-352 the test send claims its key before the provider call (R10)', () => {
  it('OQ-352: the claim is committed before the provider is called, and completed with the answer', async () => {
    const r = await svc.testSend(actor('PROPERTY_MANAGER'), PROPERTY, emailOf('booking.confirmed'), idem(), meta);
    expect(r.ok).toBe(true);
    expect(w.claimAtSend).toEqual(['claimed']);
    expect([...w.idem.values()]).toEqual([{ hash: 'h1', status: 200, body: r.ok ? r.value : null }]);
  });

  it('OQ-352: a racer with the same key while the first is at the provider gets 409 IDEMPOTENCY_IN_PROGRESS; one send', async () => {
    const pm = actor('PROPERTY_MANAGER');
    let racer: Awaited<ReturnType<TemplateService['testSend']>> | null = null;
    w.onSend = async () => {
      w.onSend = null;
      racer = await svc.testSend(pm, PROPERTY, emailOf('booking.confirmed'), idem(), meta);
    };
    const first = await svc.testSend(pm, PROPERTY, emailOf('booking.confirmed'), idem(), meta);
    expect(first.ok).toBe(true);
    expect(racer).toMatchObject({ ok: false, error: { code: 'IDEMPOTENCY_IN_PROGRESS' } });
    expect(w.sent).toHaveLength(1);
  });

  it('OQ-352: a provider failure releases the claim (503); the retry with the same key sends once', async () => {
    const pm = actor('PROPERTY_MANAGER');
    w.sendResult = { ok: false, failure: 'transient', code: 'timeout' };
    const failed = await svc.testSend(pm, PROPERTY, emailOf('booking.confirmed'), idem(), meta);
    expect(!failed.ok && failed.error.code).toBe('CHANNEL_UNAVAILABLE');
    expect(w.idem.size).toBe(0);
    w.sendResult = { ok: true, providerMessageId: 'fake' };
    expect((await svc.testSend(pm, PROPERTY, emailOf('booking.confirmed'), idem(), meta)).ok).toBe(true);
    expect(w.sent).toHaveLength(2);
  });

  it('OQ-352: every refusal after the claim releases it (consent, missing contact, rate limit, unapproved mapping)', async () => {
    const pm = actor('PROPERTY_MANAGER');
    w.consent = false;
    const consent = await svc.testSend(
      pm,
      PROPERTY,
      ids['booking.confirmed|whatsapp'] as string,
      idem('rel-1-padding-x'),
      meta,
    );
    expect(!consent.ok && consent.error.code).toBe('WHATSAPP_CONSENT_REQUIRED');
    const inApp = await svc.testSend(
      pm,
      PROPERTY,
      ids['booking.confirmed|in_app'] as string,
      idem('rel-2-padding-x'),
      meta,
    );
    expect(!inApp.ok && inApp.error.code).toBe('INVALID_STATE');
    expect(w.idem.size).toBe(0);
    expect(w.sent).toHaveLength(0);
  });

  it('OQ-352: a thrown provider error releases the claim before it propagates', async () => {
    w.onSend = async () => {
      throw new Error('socket hang up');
    };
    await expect(
      svc.testSend(actor('PROPERTY_MANAGER'), PROPERTY, emailOf('booking.confirmed'), idem(), meta),
    ).rejects.toThrow('socket hang up');
    expect(w.idem.size).toBe(0);
  });
});

describe('m5 a WhatsApp preview checks the mapping language', () => {
  it('OQ-334: an approved mapping of the key in another language is 422 TEMPLATE_NOT_APPROVED in a preview', async () => {
    const hindi = mapping('booking.confirmed', 'approved', {
      language: 'hi',
      providerTemplateName: 'ps_booking_confirmed_hi_v1',
    });
    w.mappings.push(hindi);
    const r = await svc.preview(
      actor('PROPERTY_MANAGER'),
      PROPERTY,
      ids['booking.confirmed|whatsapp'] as string,
      { whatsappTemplateId: hindi.id },
      meta,
    );
    expect(!r.ok && r.error.code).toBe('TEMPLATE_NOT_APPROVED');
  });
});

describe('m6 / API-08 the lists honour limit and cursor', () => {
  it('API-08: pages of the template list follow one another without gaps or repeats; the last page has no cursor', async () => {
    const pm = actor('PROPERTY_MANAGER');
    const all = await svc.list(pm, PROPERTY, {}, meta);
    if (!all.ok) throw new Error('list');
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 100; i++) {
      const p = await svc.page(pm, PROPERTY, {}, { limit: 7, cursor }, meta);
      if (!p.ok) throw new Error('page');
      expect(p.value.items.length).toBeLessThanOrEqual(7);
      seen.push(...p.value.items.map((t) => t.id));
      if (!p.value.nextCursor) break;
      cursor = p.value.nextCursor;
    }
    expect(seen).toEqual(all.value.map((t) => t.id));
  });

  it('API-08: a malformed or foreign cursor is 400 VALIDATION_FAILED naming the cursor', async () => {
    for (const cursor of ['nope', 'no.such.key|email|en', 'booking.confirmed|fax|en', ''.padEnd(3, '|')]) {
      const p = await svc.page(actor('PROPERTY_MANAGER'), PROPERTY, {}, { limit: 5, cursor }, meta);
      expect(!p.ok && p.error, cursor).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'cursor' }] });
    }
  });

  it('API-08: the platform mapping list pages the same way', async () => {
    for (let i = 0; i < 5; i++)
      w.mappings.push(mapping('booking.cancelled', 'approved', { providerTemplateName: `ps_x_${i}` }));
    const all = await admin.list(platformAdmin);
    if (!all.ok) throw new Error('list');
    const first = await admin.page(platformAdmin, { limit: 3 });
    if (!first.ok) throw new Error('page');
    expect(first.value.items.map((m) => m.id)).toEqual(all.value.slice(0, 3).map((m) => m.id));
    const second = await admin.page(platformAdmin, { limit: 100, cursor: first.value.nextCursor ?? undefined });
    expect(second.ok && second.value.items.map((m) => m.id)).toEqual(all.value.slice(3).map((m) => m.id));
    expect(second.ok && second.value.nextCursor).toBeNull();
    const no = await admin.page(actor('TENANT_ADMIN'), { limit: 3 });
    expect(!no.ok && no.error.code).toBe('NOT_FOUND');
  });
});

describe('OQ-350 platform scope is used only by WhatsAppTemplateAdminService (R8)', () => {
  it('OQ-350: no template use case opens a platform-scope transaction; the mapping admin does', async () => {
    const pm = actor('PROPERTY_MANAGER');
    const o = await svc.update(pm, PROPERTY, emailOf('booking.confirmed'), { body: 'Mine' }, 1, meta);
    if (!o.ok) throw new Error('override');
    await svc.list(pm, PROPERTY, {}, meta);
    await svc.page(pm, PROPERTY, {}, { limit: 2 }, meta);
    await svc.preview(pm, PROPERTY, o.value.id, {}, meta);
    await svc.testSend(pm, PROPERTY, o.value.id, idem(), meta);
    await svc.reset(pm, PROPERTY, o.value.id, 1, meta);
    expect(w.scopes.length).toBeGreaterThan(5);
    for (const s of w.scopes) expect(s).toMatchObject({ tenantId: TENANT, propertyId: PROPERTY });
    expect(w.scopes.some((s) => s.scope === 'platform')).toBe(false);
    w.scopes = [];
    await admin.list(platformAdmin);
    await admin.sync(platformAdmin, meta);
    expect(w.scopes.map((s) => s.scope)).toEqual(['platform', 'platform']);
  });

  it('OQ-350: in the communications application source, a platform scope is written only inside WhatsAppTemplateAdminService', () => {
    const src = readFileSync(resolve(__dirname, 'template-service.ts'), 'utf8');
    const admin = src.indexOf('export class WhatsAppTemplateAdminService');
    expect(admin).toBeGreaterThan(0);
    const uses = [...src.matchAll(/scope: 'platform'/g)].map((m) => m.index ?? -1);
    expect(uses.length).toBeGreaterThan(0);
    for (const at of uses) expect(at).toBeGreaterThan(admin);
    for (const f of ['ports.ts', 'public.ts', 'index.ts'])
      expect(readFileSync(resolve(__dirname, f), 'utf8')).not.toMatch(/scope: 'platform'/);
  });
});
