import {
  abort,
  appError,
  AppErrorCodes,
  type AuditEntry,
  type IdempotencyClaim,
  type RequestMeta,
} from '@propsquare/application-kernel';
import {
  NOTICE_CATALOGUE,
  type ChannelKind,
  type NotificationTemplate,
  type WhatsAppApprovalStatus,
} from '@propsquare/domain-communications';
import type { Actor, Grant, TenantRole, Uuid } from '@propsquare/shared-kernel';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  TemplateService,
  TEST_SENDS_PER_USER_PER_HOUR,
  WhatsAppTemplateAdminService,
  type ChannelSendResult,
  type CommunicationsDeps,
  type CommunicationsScope,
  type CommunicationsTx,
  type PropertyMessagingFacts,
  type StoredTemplate,
  type StoredWhatsAppMapping,
} from './index';

/**
 * I7 slice 1 (COM-05, COM-08, COM-15, OQ-334, OQ-338, BR-ACC-01, ADR-0007, ADR-0018): the template use cases against in-memory
 * ports. Permissions per OQ-338 (staff with announcement read see templates; only the tenant admin and the property manager edit,
 * reset, preview and test-send them), COM-08 offering by the property's notificationTypes, platform defaults and per-property
 * overrides with optimistic versions, previews with synthetic data, test sends to the fake channels only (the caller's own
 * verified address, rate limited, idempotent, with no transaction open around the provider call), and the platform admin's
 * WhatsApp mapping list and provider sync (only approved mappings are ever used).
 */
const ID = (n: number) => `0195f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const TENANT = ID(1);
const OTHER_TENANT = ID(2);
const PROPERTY = ID(3);
const OTHER_PROPERTY = ID(4);
const USER = ID(5);
const NOW = new Date('2026-12-10T04:30:00.000Z');
const meta: RequestMeta = { requestId: 'req-1', ip: null, userAgent: null };
const I6_TYPES = [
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

// ---------------------------------------------------------------- in-memory ports ----------------------------------------

let seq = 1000;
const nextId = () => ID(++seq);

interface World {
  templates: StoredTemplate[];
  mappings: StoredWhatsAppMapping[];
  audit: AuditEntry[];
  denials: unknown[];
  idem: Map<string, { hash: string; status: number | null; body: unknown }>;
  openTx: number;
  sent: { channel: ChannelKind; to: string; insideTx: boolean; payload: unknown }[];
  facts: PropertyMessagingFacts[];
  moduleOn: boolean;
  contacts: Map<string, { email: string | null; mobile: string | null }>;
  consent: boolean;
  consentAsks: unknown[][];
  limiterCount: number;
  sendResult: ChannelSendResult;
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
        (t.tenantId === scope.tenantId && (scope.propertyId == null || t.propertyId === scope.propertyId)));
    return {
      templates: {
        listVisible: async (filter) =>
          w.templates.filter(
            (t) =>
              visible(t) &&
              (!filter?.templateKey || t.templateKey === filter.templateKey) &&
              (!filter?.channel || t.channel === filter.channel),
          ),
        get: async (id) => w.templates.find((t) => t.id === id && visible(t)) ?? null,
        findOverride: async (key, channel, language) =>
          w.templates.find(
            (t) =>
              visible(t) &&
              t.tenantId !== null &&
              t.templateKey === key &&
              t.channel === channel &&
              t.language === language,
          ) ?? null,
        insertOverride: async (row) => {
          if (
            w.templates.some(
              (t) =>
                t.deletedAt == null &&
                t.tenantId === row.tenantId &&
                t.propertyId === row.propertyId &&
                t.templateKey === row.templateKey &&
                t.channel === row.channel,
            )
          )
            return false;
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
        list: async () => w.mappings.filter((m) => m.tenantId === null),
        getMany: async (ids) => w.mappings.filter((m) => ids.includes(m.id)),
        setStatus: async (id, status, at, expected) => {
          const i = w.mappings.findIndex((m) => m.id === id);
          const cur = w.mappings[i];
          if (!cur || cur.version !== expected || scope.scope !== 'platform') return false;
          w.mappings[i] = { ...cur, approvalStatus: status, statusSyncedAt: at, version: cur.version + 1 };
          return true;
        },
      },
      audit: { record: async (e) => void w.audit.push(e) },
      // I7 slice 1 fix (R7 / OQ-349): revisions are recorded; the fix pass's revision tests live in templates-gaps.test.ts.
      revisions: { append: async () => undefined },
      // R10 / OQ-352: the claim is committed before the provider call (status null) and released on a failure.
      idempotency: {
        claim: async (c: IdempotencyClaim) => {
          const k = `${c.tenantId}:${c.actorId}:${c.key}`;
          const stored = w.idem.get(k);
          if (!stored) {
            w.idem.set(k, { hash: c.requestHash, status: null, body: null });
            return { kind: 'proceed' };
          }
          if (stored.hash !== c.requestHash) abort(appError(AppErrorCodes.IDEMPOTENCY_KEY_REUSED, 'reused'));
          if (stored.status === null) abort(appError(AppErrorCodes.IDEMPOTENCY_IN_PROGRESS, 'in progress'));
          return { kind: 'replay', status: stored.status, body: stored.body };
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
      w.sent.push({ channel: kind, to: m.to, insideTx: w.openTx > 0, payload: m });
      return w.sendResult;
    };
  return {
    uow: {
      run: async (scope, fn) => {
        w.openTx += 1;
        try {
          return await fn(txFor(scope));
        } finally {
          w.openTx -= 1;
        }
      },
    },
    denials: { recordDenied: async (d) => void w.denials.push(d) },
    ids: { next: () => nextId() as Uuid },
    clock: { now: () => NOW },
    properties: { facts: async (t, ids) => w.facts.filter((f) => t === TENANT && ids.includes(f.id)) },
    modules: { isEnabled: async () => w.moduleOn },
    contacts: {
      contacts: async (t, ids) => new Map([...w.contacts].filter(([id]) => t === TENANT && ids.includes(id))),
    },
    consent: {
      consentedUsers: async () => new Set<string>(),
      hasConsent: async (...args: unknown[]) => {
        w.consentAsks.push(args);
        return w.consent;
      },
    },
    email: { send: channel('email') },
    whatsapp: { send: channel('whatsapp') },
    whatsappDirectory: { list: async () => w.directory },
    limiter: {
      hit: async (_key, limit) => {
        w.limiterCount += 1;
        return { allowed: w.limiterCount <= limit };
      },
    },
  };
}

let svc: TemplateService;
let admin: WhatsAppTemplateAdminService;
const ids: Record<string, string> = {};

beforeEach(() => {
  w = {
    templates: [],
    mappings: [],
    audit: [],
    denials: [],
    idem: new Map(),
    openTx: 0,
    sent: [],
    facts: [
      {
        id: PROPERTY,
        name: 'Green Meadows',
        status: 'active',
        timezone: 'Asia/Kolkata',
        notificationTypes: I6_TYPES,
      },
    ],
    moduleOn: true,
    contacts: new Map([[USER, { email: 'staff.one@example.test', mobile: '+919000000001' }]]),
    consent: false,
    consentAsks: [],
    limiterCount: 0,
    sendResult: { ok: true, providerMessageId: 'fake-1' },
    directory: { ok: true, templates: [] },
  };
  const approved = mapping('booking.confirmed', 'approved');
  const approvedV2 = mapping('booking.confirmed', 'approved', { providerTemplateName: 'ps_booking_confirmed_v2' });
  const pending = mapping('booking.confirmed', 'pending', { providerTemplateName: 'ps_booking_confirmed_v3' });
  const reminderPaused = mapping('booking.reminder', 'paused');
  w.mappings.push(approved, approvedV2, pending, reminderPaused);
  for (const e of NOTICE_CATALOGUE)
    for (const c of e.channels) {
      const m = c === 'whatsapp' ? (e.templateKey === 'booking.reminder' ? reminderPaused : approved) : null;
      const row = def(e.templateKey, c, m ? { whatsappTemplateId: m.id } : {});
      w.templates.push(row);
      ids[`${e.templateKey}|${c}`] = row.id;
    }
  ids.approved = approved.id;
  ids.approvedV2 = approvedV2.id;
  ids.pending = pending.id;
  const d = deps();
  svc = new TemplateService(d);
  admin = new WhatsAppTemplateAdminService(d);
});

const emailOf = (key: string) => ids[`${key}|email`] as string;
const waOf = (key: string) => ids[`${key}|whatsapp`] as string;

// ---------------------------------------------------------------- tests --------------------------------------------------

describe('COM-05 / COM-08 GET notification-templates', () => {
  it('COM-08: lists the effective template of every offered key per channel; booking_money, staff_operational and secret keys are not offered', async () => {
    const r = await svc.list(actor('PROPERTY_MANAGER'), PROPERTY, {}, meta);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const keys = new Set(r.value.map((t) => t.templateKey));
    expect(keys.has('booking.confirmed')).toBe(true);
    expect(keys.has('receivables.invoice.issued')).toBe(true);
    for (const k of ['booking.deposit_released', 'staff.invoice_run.posted', 'identity.invitation', 'identity.otp'])
      expect(keys.has(k), k).toBe(false);
    const offered = NOTICE_CATALOGUE.filter(
      (e) => !e.secret && e.notificationType !== null && I6_TYPES.includes(e.notificationType),
    );
    expect(r.value).toHaveLength(offered.length * 3);
    for (const t of r.value) expect(t.source).toBe('platform');
  });

  it('COM-08: a property whose notificationTypes include booking_money is offered the deposit notices', async () => {
    w.facts[0] = { ...w.facts[0]!, notificationTypes: [...I6_TYPES, 'booking_money'] };
    const r = await svc.list(actor('PROPERTY_MANAGER'), PROPERTY, { templateKey: 'booking.deposit_released' }, meta);
    expect(r.ok && r.value.map((t) => t.channel)).toEqual(['in_app', 'email', 'whatsapp']);
  });

  it('COM-15 / OQ-334: a WhatsApp item shows its mapping, approval status and usability, and the approved choices of its key only', async () => {
    const r = await svc.list(actor('PROPERTY_MANAGER'), PROPERTY, { channel: 'whatsapp' }, meta);
    if (!r.ok) throw new Error('list');
    const confirmed = r.value.find((t) => t.templateKey === 'booking.confirmed')!;
    expect(confirmed.whatsapp).toMatchObject({
      mappingId: ids.approved,
      approvalStatus: 'approved',
      usable: true,
    });
    expect(confirmed.whatsapp?.choices.map((c) => c.id).sort()).toEqual([ids.approved, ids.approvedV2].sort());
    const reminder = r.value.find((t) => t.templateKey === 'booking.reminder')!;
    expect(reminder.whatsapp).toMatchObject({ approvalStatus: 'paused', usable: false, choices: [] });
  });

  it('COM-05: each item names its merge-field allowlist', async () => {
    const r = await svc.list(
      actor('AUDITOR'),
      PROPERTY,
      { templateKey: 'receivables.invoice.issued', channel: 'email' },
      meta,
    );
    expect(r.ok && r.value[0]?.mergeFields).toEqual(
      expect.arrayContaining(['invoice.total', 'invoice.link', 'recipient.name']),
    );
  });

  it.each(['TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT', 'FRONT_DESK', 'AUDITOR'] as const)(
    'OQ-338: %s reads the templates',
    async (role) => {
      expect((await svc.list(actor(role), PROPERTY, {}, meta)).ok).toBe(true);
    },
  );

  it('OQ-338: a consumer never reads templates (403 FORBIDDEN)', async () => {
    const r = await svc.list(actor('CONSUMER'), PROPERTY, {}, meta);
    expect(!r.ok && r.error.code).toBe('FORBIDDEN');
  });

  it("BR-ACC-01: another tenant's property is 404 and the attempt is recorded", async () => {
    const r = await svc.list(
      actor('TENANT_ADMIN', {
        activeTenantId: OTHER_TENANT,
        grants: [{ role: 'TENANT_ADMIN', tenantId: OTHER_TENANT, propertyId: null }],
      }),
      PROPERTY,
      {},
      meta,
    );
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    expect(w.denials).toHaveLength(1);
  });

  it('BR-ACC-01: a property outside the staff grant is 404 and recorded', async () => {
    const r = await svc.list(actor('PROPERTY_MANAGER'), OTHER_PROPERTY, {}, meta);
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    expect(w.denials).toHaveLength(1);
  });

  it('ORG-04: the communications module disabled is 403 MODULE_DISABLED', async () => {
    w.moduleOn = false;
    const r = await svc.list(actor('PROPERTY_MANAGER'), PROPERTY, {}, meta);
    expect(!r.ok && r.error.code).toBe('MODULE_DISABLED');
  });
});

describe('COM-05 PUT notification-templates/{templateId}', () => {
  const edit = { subject: 'Booked: {{booking.amenity}}', body: 'Hi {{recipient.name}}, see {{booking.link}}' };

  it('COM-05: editing a platform default creates the property override (version 1) and audits it; the default is unchanged', async () => {
    const id = emailOf('booking.confirmed');
    const r = await svc.update(actor('PROPERTY_MANAGER'), PROPERTY, id, edit, 1, meta);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toMatchObject({ source: 'property', version: 1, subject: edit.subject, body: edit.body });
    expect(r.value.id).not.toBe(id);
    const stored = w.templates.find((t) => t.id === r.value.id)!;
    expect(stored).toMatchObject({
      tenantId: TENANT,
      propertyId: PROPERTY,
      templateKey: 'booking.confirmed',
      channel: 'email',
    });
    expect(w.templates.find((t) => t.id === id)).toMatchObject({ subject: 'Default booking.confirmed', version: 1 });
    expect(w.audit.map((a) => a.action)).toEqual(['communications.template.overridden']);
    const list = await svc.list(
      actor('PROPERTY_MANAGER'),
      PROPERTY,
      { templateKey: 'booking.confirmed', channel: 'email' },
      meta,
    );
    expect(list.ok && list.value.map((t) => [t.id, t.source])).toEqual([[r.value.id, 'property']]);
  });

  it('COM-05: editing the override bumps its version; a stale version is 409 VERSION_CONFLICT', async () => {
    const first = await svc.update(actor('TENANT_ADMIN'), PROPERTY, emailOf('booking.confirmed'), edit, 1, meta);
    if (!first.ok) throw new Error('first');
    const second = await svc.update(actor('TENANT_ADMIN'), PROPERTY, first.value.id, { body: 'Changed' }, 1, meta);
    expect(second.ok && second.value.version).toBe(2);
    const stale = await svc.update(actor('TENANT_ADMIN'), PROPERTY, first.value.id, { body: 'Again' }, 1, meta);
    expect(!stale.ok && stale.error.code).toBe('VERSION_CONFLICT');
    expect(w.audit.map((a) => a.action)).toEqual([
      'communications.template.overridden',
      'communications.template.updated',
    ]);
  });

  it('COM-05: editing the default again while an override exists is 409 VERSION_CONFLICT (the client read a stale list)', async () => {
    await svc.update(actor('PROPERTY_MANAGER'), PROPERTY, emailOf('booking.confirmed'), edit, 1, meta);
    const again = await svc.update(actor('PROPERTY_MANAGER'), PROPERTY, emailOf('booking.confirmed'), edit, 1, meta);
    expect(!again.ok && again.error.code).toBe('VERSION_CONFLICT');
  });

  it('COM-05: a stale version of the default is 409 VERSION_CONFLICT', async () => {
    const r = await svc.update(actor('PROPERTY_MANAGER'), PROPERTY, emailOf('booking.confirmed'), edit, 7, meta);
    expect(!r.ok && r.error.code).toBe('VERSION_CONFLICT');
  });

  it('COM-05: an unknown merge field is 400 TEMPLATE_MERGE_FIELD_UNKNOWN and nothing is written', async () => {
    const r = await svc.update(
      actor('PROPERTY_MANAGER'),
      PROPERTY,
      emailOf('booking.confirmed'),
      { body: '{{invoice.total}}' },
      1,
      meta,
    );
    expect(!r.ok && r.error.code).toBe('TEMPLATE_MERGE_FIELD_UNKNOWN');
    expect(w.templates.filter((t) => t.tenantId !== null)).toHaveLength(0);
    expect(w.audit).toHaveLength(0);
  });

  it.each(['ACCOUNTANT', 'FRONT_DESK', 'AUDITOR', 'CONSUMER'] as const)(
    'OQ-338: %s may not edit (403)',
    async (role) => {
      const r = await svc.update(actor(role), PROPERTY, emailOf('booking.confirmed'), edit, 1, meta);
      expect(!r.ok && r.error.code).toBe('FORBIDDEN');
    },
  );

  it('COM-08: a key the property does not offer is 404 (recorded)', async () => {
    const r = await svc.update(actor('PROPERTY_MANAGER'), PROPERTY, emailOf('booking.deposit_released'), edit, 1, meta);
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    expect(w.denials).toHaveLength(1);
  });

  it('OQ-331: a secret key (the invitation) is 404 at the property endpoints', async () => {
    const r = await svc.update(actor('TENANT_ADMIN'), PROPERTY, emailOf('identity.invitation'), edit, 1, meta);
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
  });

  it("BR-ACC-01: another property's override is 404 (recorded)", async () => {
    const foreign = def('booking.confirmed', 'email', { tenantId: TENANT, propertyId: OTHER_PROPERTY });
    w.templates.push(foreign);
    const r = await svc.update(actor('TENANT_ADMIN'), PROPERTY, foreign.id, edit, 1, meta);
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    expect(w.denials).toHaveLength(1);
  });

  it('ORG-07: an archived property refuses template writes (422 PROPERTY_ARCHIVED)', async () => {
    w.facts[0] = { ...w.facts[0]!, status: 'archived' };
    const r = await svc.update(actor('PROPERTY_MANAGER'), PROPERTY, emailOf('booking.confirmed'), edit, 1, meta);
    expect(!r.ok && r.error.code).toBe('PROPERTY_ARCHIVED');
  });

  it('OQ-334: a property chooses another approved WhatsApp mapping of the key', async () => {
    const r = await svc.update(
      actor('PROPERTY_MANAGER'),
      PROPERTY,
      waOf('booking.confirmed'),
      { whatsappTemplateId: ids.approvedV2 },
      1,
      meta,
    );
    expect(r.ok && r.value.whatsapp).toMatchObject({ mappingId: ids.approvedV2, usable: true });
  });

  it('OQ-334: an unapproved mapping is never chosen (422 TEMPLATE_NOT_APPROVED); free WhatsApp text is refused (400)', async () => {
    const pending = await svc.update(
      actor('PROPERTY_MANAGER'),
      PROPERTY,
      waOf('booking.confirmed'),
      { whatsappTemplateId: ids.pending },
      1,
      meta,
    );
    expect(!pending.ok && pending.error.code).toBe('TEMPLATE_NOT_APPROVED');
    const text = await svc.update(
      actor('PROPERTY_MANAGER'),
      PROPERTY,
      waOf('booking.confirmed'),
      { body: 'free text' },
      1,
      meta,
    );
    expect(!text.ok && text.error.code).toBe('VALIDATION_FAILED');
    expect(w.templates.filter((t) => t.tenantId !== null)).toHaveLength(0);
  });
});

describe('COM-05 POST notification-templates/{templateId}/reset', () => {
  it('COM-05: reset removes the override (soft delete) and the default is effective again; audited', async () => {
    const o = await svc.update(
      actor('PROPERTY_MANAGER'),
      PROPERTY,
      emailOf('booking.confirmed'),
      { body: 'Mine' },
      1,
      meta,
    );
    if (!o.ok) throw new Error('override');
    const r = await svc.reset(actor('PROPERTY_MANAGER'), PROPERTY, o.value.id, 1, meta);
    expect(r.ok && [r.value.id, r.value.source]).toEqual([emailOf('booking.confirmed'), 'platform']);
    expect(w.templates.find((t) => t.id === o.value.id)?.deletedAt).toEqual(NOW);
    expect(w.audit.map((a) => a.action)).toEqual([
      'communications.template.overridden',
      'communications.template.reset',
    ]);
  });

  it('COM-05: resetting a platform default is 409 INVALID_STATE; a stale version 409 VERSION_CONFLICT', async () => {
    const d = await svc.reset(actor('PROPERTY_MANAGER'), PROPERTY, emailOf('booking.confirmed'), 1, meta);
    expect(!d.ok && d.error.code).toBe('INVALID_STATE');
    const o = await svc.update(
      actor('PROPERTY_MANAGER'),
      PROPERTY,
      emailOf('booking.confirmed'),
      { body: 'Mine' },
      1,
      meta,
    );
    if (!o.ok) throw new Error('override');
    const stale = await svc.reset(actor('PROPERTY_MANAGER'), PROPERTY, o.value.id, 5, meta);
    expect(!stale.ok && stale.error.code).toBe('VERSION_CONFLICT');
  });

  it('OQ-338: an accountant may not reset (403)', async () => {
    const r = await svc.reset(actor('ACCOUNTANT'), PROPERTY, emailOf('booking.confirmed'), 1, meta);
    expect(!r.ok && r.error.code).toBe('FORBIDDEN');
  });
});

describe('COM-05 POST notification-templates/{templateId}/preview', () => {
  it('COM-05: an email preview renders the stored template with synthetic sample data (the HTML equals the text when nothing needs escaping)', async () => {
    const r = await svc.preview(actor('PROPERTY_MANAGER'), PROPERTY, emailOf('booking.confirmed'), {}, meta);
    expect(r.ok && r.value.rendered).toEqual({
      channel: 'email',
      subject: 'Default booking.confirmed',
      text: 'Hello Asha Example from Sample Residency',
      html: 'Hello Asha Example from Sample Residency',
    });
  });

  it('COM-05: a draft is previewed before saving; an unknown field in it is 400 TEMPLATE_MERGE_FIELD_UNKNOWN', async () => {
    const ok = await svc.preview(
      actor('PROPERTY_MANAGER'),
      PROPERTY,
      ids['booking.confirmed|in_app']!,
      { subject: '{{booking.amenity}}', body: 'At {{booking.start}}' },
      meta,
    );
    expect(ok.ok && ok.value.rendered).toEqual({ channel: 'in_app', title: 'Party Hall', body: 'At 20-12-2026 18:00' });
    const bad = await svc.preview(
      actor('PROPERTY_MANAGER'),
      PROPERTY,
      emailOf('booking.confirmed'),
      { body: '{{otp.code}}' },
      meta,
    );
    expect(!bad.ok && bad.error.code).toBe('TEMPLATE_MERGE_FIELD_UNKNOWN');
    expect(w.audit).toHaveLength(0);
  });

  it('OQ-334: a WhatsApp preview fills the approved mapping; a paused mapping is 422 TEMPLATE_NOT_APPROVED', async () => {
    const r = await svc.preview(actor('PROPERTY_MANAGER'), PROPERTY, waOf('booking.confirmed'), {}, meta);
    expect(r.ok && r.value.rendered).toMatchObject({
      channel: 'whatsapp',
      variables: ['Asha Example', 'Sample Residency'],
    });
    const paused = await svc.preview(actor('PROPERTY_MANAGER'), PROPERTY, waOf('booking.reminder'), {}, meta);
    expect(!paused.ok && paused.error.code).toBe('TEMPLATE_NOT_APPROVED');
  });
});

describe('COM-05 POST notification-templates/{templateId}/test-send (ADR-0007, ADR-0018)', () => {
  const idem = (key = 'test-send-key-0001', requestHash = 'h1') => ({ key, requestHash });

  it('R28 M5: a test send has no message: its reference is marked untracked (the webhook skips its callbacks, no unmatched alert)', async () => {
    await svc.testSend(actor('PROPERTY_MANAGER'), PROPERTY, emailOf('booking.confirmed'), idem(), meta);
    w.consent = true;
    await svc.testSend(
      actor('PROPERTY_MANAGER'),
      PROPERTY,
      waOf('booking.confirmed'),
      idem('wa-untracked-key-01'),
      meta,
    );
    const refs = w.sent.map((x) => (x.payload as { clientReference: string }).clientReference);
    expect(refs).toHaveLength(2);
    for (const ref of refs) expect(ref).toMatch(/^untracked-[0-9a-f-]{36}$/);
  });

  it("COM-05: an email test goes to the caller's own verified email through the channel port, with no transaction open; the answer masks it", async () => {
    const r = await svc.testSend(actor('PROPERTY_MANAGER'), PROPERTY, emailOf('booking.confirmed'), idem(), meta);
    expect(r.ok && r.value).toMatchObject({
      templateId: emailOf('booking.confirmed'),
      channel: 'email',
      sentTo: 's•••@e•••.test',
      sentAt: NOW.toISOString(),
    });
    expect(w.sent).toEqual([
      expect.objectContaining({ channel: 'email', to: 'staff.one@example.test', insideTx: false }),
    ]);
    expect(w.audit.map((a) => a.action)).toEqual(['communications.template.test-sent']);
    expect(JSON.stringify(w.audit)).not.toContain('staff.one@example.test');
  });

  it('ADR-0007: the same key answers the first answer and sends nothing more; the same key with another request is 422 IDEMPOTENCY_KEY_REUSED', async () => {
    const first = await svc.testSend(actor('PROPERTY_MANAGER'), PROPERTY, emailOf('booking.confirmed'), idem(), meta);
    const again = await svc.testSend(actor('PROPERTY_MANAGER'), PROPERTY, emailOf('booking.confirmed'), idem(), meta);
    expect(again).toEqual(first);
    expect(w.sent).toHaveLength(1);
    const reused = await svc.testSend(
      actor('PROPERTY_MANAGER'),
      PROPERTY,
      emailOf('booking.confirmed'),
      idem(undefined, 'h2'),
      meta,
    );
    expect(!reused.ok && reused.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it(`NFR-07: more than ${TEST_SENDS_PER_USER_PER_HOUR} test sends an hour is 429 RATE_LIMITED`, async () => {
    for (let i = 0; i < TEST_SENDS_PER_USER_PER_HOUR; i++)
      expect(
        (
          await svc.testSend(
            actor('PROPERTY_MANAGER'),
            PROPERTY,
            emailOf('booking.confirmed'),
            idem(`k-${i}-padding-xx`),
            meta,
          )
        ).ok,
      ).toBe(true);
    const r = await svc.testSend(
      actor('PROPERTY_MANAGER'),
      PROPERTY,
      emailOf('booking.confirmed'),
      idem('k-over-padding-xx'),
      meta,
    );
    expect(!r.ok && r.error.code).toBe('RATE_LIMITED');
    expect(w.sent).toHaveLength(TEST_SENDS_PER_USER_PER_HOUR);
  });

  it('COM-05: a caller without a verified email is 422 UNVERIFIED_IDENTIFIER and nothing is sent', async () => {
    w.contacts.set(USER, { email: null, mobile: null });
    const r = await svc.testSend(actor('PROPERTY_MANAGER'), PROPERTY, emailOf('booking.confirmed'), idem(), meta);
    expect(!r.ok && r.error.code).toBe('UNVERIFIED_IDENTIFIER');
    expect(w.sent).toHaveLength(0);
  });

  it('COM-05 / OQ-330: a WhatsApp test needs the caller’s consent (422 WHATSAPP_CONSENT_REQUIRED); with it, the approved mapping goes to the caller’s own number', async () => {
    const refused = await svc.testSend(actor('PROPERTY_MANAGER'), PROPERTY, waOf('booking.confirmed'), idem(), meta);
    expect(!refused.ok && refused.error.code).toBe('WHATSAPP_CONSENT_REQUIRED');
    w.consent = true;
    const r = await svc.testSend(
      actor('PROPERTY_MANAGER'),
      PROPERTY,
      waOf('booking.confirmed'),
      idem('wa-consented-key-01'),
      meta,
    );
    expect(r.ok && r.value).toMatchObject({ channel: 'whatsapp', sentTo: '••••0001' });
    expect(w.sent).toEqual([
      expect.objectContaining({
        channel: 'whatsapp',
        to: '+919000000001',
        insideTx: false,
        payload: expect.objectContaining({ providerTemplateName: 'ps_booking_confirmed_v1' }),
      }),
    ]);
  });

  it('R14 m4 / OQ-330: the WhatsApp test send asks for the caller’s consent in the property (member or user recipient)', async () => {
    w.consent = true;
    await svc.testSend(actor('PROPERTY_MANAGER'), PROPERTY, waOf('booking.confirmed'), idem('wa-m4-key-000001'), meta);
    expect(w.consentAsks).toEqual([[TENANT, USER, PROPERTY]]);
  });

  it('OQ-334: an unapproved WhatsApp mapping is never sent (422 TEMPLATE_NOT_APPROVED), consent or not', async () => {
    w.consent = true;
    const r = await svc.testSend(actor('PROPERTY_MANAGER'), PROPERTY, waOf('booking.reminder'), idem(), meta);
    expect(!r.ok && r.error.code).toBe('TEMPLATE_NOT_APPROVED');
    expect(w.sent).toHaveLength(0);
  });

  it('COM-05: in-app has no test send (409 INVALID_STATE; preview it instead)', async () => {
    const r = await svc.testSend(actor('PROPERTY_MANAGER'), PROPERTY, ids['booking.confirmed|in_app']!, idem(), meta);
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
  });

  it('COM-01: a channel that cannot send is 503 CHANNEL_UNAVAILABLE and no answer is stored for the key', async () => {
    w.sendResult = { ok: false, failure: 'transient', code: 'timeout' };
    const r = await svc.testSend(actor('PROPERTY_MANAGER'), PROPERTY, emailOf('booking.confirmed'), idem(), meta);
    expect(!r.ok && r.error.code).toBe('CHANNEL_UNAVAILABLE');
    expect(w.idem.size).toBe(0);
  });

  it('OQ-338: front desk may not test-send (403)', async () => {
    const r = await svc.testSend(actor('FRONT_DESK'), PROPERTY, emailOf('booking.confirmed'), idem(), meta);
    expect(!r.ok && r.error.code).toBe('FORBIDDEN');
    expect(w.sent).toHaveLength(0);
  });
});

describe('COM-15 / OQ-334 platform WhatsApp mappings', () => {
  it('ADM-05: only a platform admin lists the mappings; anyone else gets 404', async () => {
    const r = await admin.list(platformAdmin);
    expect(r.ok && r.value.map((m) => m.id).sort()).toEqual(w.mappings.map((m) => m.id).sort());
    const no = await admin.list(actor('TENANT_ADMIN'));
    expect(!no.ok && no.error.code).toBe('NOT_FOUND');
  });

  it('COM-15: sync copies the provider statuses (fake directory) onto the mappings and audits each change', async () => {
    w.directory = {
      ok: true,
      templates: [
        { name: 'ps_booking_confirmed_v3', language: 'en', status: 'approved' },
        { name: 'ps_booking_confirmed_v1', language: 'en', status: 'paused' },
        { name: 'ps_unknown_v1', language: 'en', status: 'approved' },
      ],
    };
    const r = await admin.sync(platformAdmin, meta);
    expect(r.ok && r.value.changed).toBe(2);
    expect(w.mappings.find((m) => m.id === ids.pending)).toMatchObject({
      approvalStatus: 'approved',
      statusSyncedAt: NOW,
    });
    expect(w.mappings.find((m) => m.id === ids.approved)).toMatchObject({ approvalStatus: 'paused' });
    expect(w.audit.map((a) => [a.action, a.actorKind, a.tenantId])).toEqual([
      ['communications.whatsapp-template.status-synced', 'platform_admin', null],
      ['communications.whatsapp-template.status-synced', 'platform_admin', null],
    ]);
    // The paused default is no longer usable by the property.
    const list = await svc.list(
      actor('PROPERTY_MANAGER'),
      PROPERTY,
      { templateKey: 'booking.confirmed', channel: 'whatsapp' },
      meta,
    );
    expect(list.ok && list.value[0]?.whatsapp).toMatchObject({ approvalStatus: 'paused', usable: false });
  });

  it('COM-15: the provider directory unavailable is 503 CHANNEL_UNAVAILABLE; a non-admin is 404', async () => {
    w.directory = { ok: false };
    const r = await admin.sync(platformAdmin, meta);
    expect(!r.ok && r.error.code).toBe('CHANNEL_UNAVAILABLE');
    const no = await admin.sync(actor('TENANT_ADMIN'), meta);
    expect(!no.ok && no.error.code).toBe('NOT_FOUND');
  });
});

/** Type-level: a template the service writes is a domain NotificationTemplate. */
export type _TemplateIsDomain = StoredTemplate extends NotificationTemplate ? true : never;
