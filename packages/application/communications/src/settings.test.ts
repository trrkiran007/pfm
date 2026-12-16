import type { AuditEntry, OutboxEvent, RequestMeta } from '@propsquare/application-kernel';
import {
  preferenceTypesFor,
  type ChannelKind,
  type ConsentRecord,
  type PreferenceEntry,
} from '@propsquare/domain-communications';
import type { Actor, Grant, TenantRole, Uuid } from '@propsquare/shared-kernel';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  CONSENT_PORT_CASES,
  ChannelSettingsService,
  CommunicationsEvents,
  PREFERENCE_BACKFILL_CONSUMER,
  PreferenceBackfill,
  PreferenceSeeder,
  PreferenceService,
  RecordedWhatsAppConsent,
  UsageService,
  type CommunicationsScope,
  type CommunicationsSettingsDeps,
  type CommunicationsSettingsTx,
  type PropertyMessagingFacts,
  type QuietHoldRelease,
  type MovedHold,
  type RecipientRef,
  type StoredChannelSetting,
  type UsageAlertMarker,
} from './index';

/**
 * I7 slice 2 (COM-06, COM-08, BR-COM-06, OQ-324, OQ-329, OQ-330, OQ-336, BR-ACC-01): the preference, consent, channel setting and
 * metering use cases against in-memory ports. The fakes keep every row under its tenant (the RLS of the real store), so a scope
 * of another tenant sees nothing.
 */
const ID = (n: number) => `0195f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const TENANT = ID(1);
const OTHER_TENANT = ID(2);
const PROPERTY = ID(3);
const OTHER_PROPERTY = ID(4);
const USER = ID(5);
const MEMBER = ID(9);
const NOW = new Date('2026-12-11T04:30:00.000Z');
const meta: RequestMeta = { requestId: 'req-1', ip: null, userAgent: null };
const TYPES_ALL = [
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
  'booking_money',
  'staff_operational',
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

let seq = 2000;
const nextId = () => ID(++seq);

interface PrefRow {
  tenantId: string;
  key: string;
  propertyId: string | null;
  entries: PreferenceEntry[];
  version: number;
  mirrored: number | null;
  directEditedAt: Date | null;
}
interface World {
  prefs: PrefRow[];
  consent: { tenantId: string; key: string; record: ConsentRecord; source: string }[];
  settings: { tenantId: string; propertyId: string; row: StoredChannelSetting }[];
  counts: Map<string, number>;
  alerts: { tenantId: string; marker: UsageAlertMarker }[];
  inbox: Set<string>;
  outbox: OutboxEvent[];
  audit: AuditEntry[];
  denials: unknown[];
  monitor: { kind: 'count' | 'alert'; name: string; attrs: Record<string, string> }[];
  facts: PropertyMessagingFacts[];
  moduleOn: boolean;
  planChannels: string[];
  limit: number | null;
  memberOf: Map<string, string>;
  backfill: {
    tenantId: string;
    memberId: string;
    propertyId: string;
    notificationPrefs: { email: boolean; sms: boolean; push: boolean };
    version: number;
  }[];
  backfillPages: number;
}
let w: World;

const rkey = (r: RecipientRef) => `${r.kind}:${r.id}`;

function txFor(scope: CommunicationsScope): CommunicationsSettingsTx {
  const tenant = scope.tenantId;
  if (!tenant) throw new Error('a settings transaction needs a tenant');
  return {
    preferences: {
      // R25 m1 (compile only): the batched read intake uses; settings never call it.
      async entriesOf(rs) {
        return new Map(
          rs.map(
            (r) => [rkey(r), w.prefs.find((p) => p.tenantId === tenant && p.key === rkey(r))?.entries ?? []] as const,
          ),
        );
      },
      async get(r) {
        const row = w.prefs.find((p) => p.tenantId === tenant && p.key === rkey(r));
        return row
          ? {
              entries: row.entries.map((e) => ({ ...e })),
              version: row.version,
              updatedAt: NOW,
              mirroredMemberVersion: row.mirrored,
              directEditedAt: row.directEditedAt,
            }
          : null;
      },
      async insert(r, propertyId, entries, mirrored, directEditedAt = null) {
        if (w.prefs.some((p) => p.tenantId === tenant && p.key === rkey(r))) return false;
        w.prefs.push({
          tenantId: tenant,
          key: rkey(r),
          propertyId,
          entries: [...entries],
          version: 1,
          mirrored,
          directEditedAt,
        });
        return true;
      },
      async replace(r, _p, entries, expected, mirrored, directEditedAt = null) {
        const row = w.prefs.find((p) => p.tenantId === tenant && p.key === rkey(r));
        if (!row || row.version !== expected) return false;
        row.entries = [...entries];
        row.version += 1;
        row.mirrored = mirrored;
        row.directEditedAt = directEditedAt;
        return true;
      },
    },
    consent: {
      async append(c) {
        w.consent.push({
          tenantId: tenant,
          key: rkey(c.recipient),
          record: { action: c.action, at: c.at },
          source: c.source,
        });
      },
      async history(r) {
        return w.consent.filter((c) => c.tenantId === tenant && c.key === rkey(r)).map((c) => c.record);
      },
      async consented(rs) {
        const out = new Set<string>();
        for (const r of rs) {
          const h = w.consent.filter((c) => c.tenantId === tenant && c.key === rkey(r));
          // F1 / R64: the port answers recipient ids (its callers look ids up), never `kind:id` keys.
          if (h.at(-1)?.record.action === 'granted') out.add(r.id);
        }
        return out;
      },
    },
    channelSettings: {
      async get() {
        const s = w.settings.find((x) => x.tenantId === tenant && x.propertyId === scope.propertyId);
        return s ? { ...s.row } : null;
      },
      async insert(id, channels) {
        if (w.settings.some((x) => x.tenantId === tenant && x.propertyId === scope.propertyId)) return null;
        const row = { id, enabledChannels: [...channels], version: 1, updatedAt: NOW };
        w.settings.push({ tenantId: tenant, propertyId: scope.propertyId as string, row });
        return { ...row };
      },
      async update(id, channels, expected) {
        const s = w.settings.find((x) => x.tenantId === tenant && x.row.id === id);
        if (!s || s.row.version !== expected) return null;
        s.row = { ...s.row, enabledChannels: [...channels], version: expected + 1 };
        return { ...s.row };
      },
    },
    usage: {
      // R17 (OQ-362): no month lock exists; the unique alert marker is the only once-guard.
      async increment(month, channel, by) {
        const k = `${tenant}|${month}|${channel}`;
        w.counts.set(k, (w.counts.get(k) ?? 0) + by);
      },
      async counts(month) {
        const out = new Map<ChannelKind, number>();
        for (const [k, v] of w.counts) {
          const [t, m, c] = k.split('|');
          if (t === tenant && m === month) out.set(c as ChannelKind, v);
        }
        return out;
      },
      async alert(month) {
        return w.alerts.find((a) => a.tenantId === tenant && a.marker.usageMonth === month)?.marker ?? null;
      },
      async insertAlert(marker) {
        if (w.alerts.some((a) => a.tenantId === tenant && a.marker.usageMonth === marker.usageMonth)) return false;
        w.alerts.push({ tenantId: tenant, marker });
        return true;
      },
    },
    inbox: {
      async seen(consumer, eventId) {
        return w.inbox.has(`${consumer}|${eventId}`);
      },
      async record(consumer, eventId) {
        w.inbox.add(`${consumer}|${eventId}`);
      },
    },
    outbox: {
      async append(e) {
        w.outbox.push(e);
      },
    },
    audit: {
      async record(e) {
        w.audit.push(e);
      },
    },
  };
}

function deps(): CommunicationsSettingsDeps {
  return {
    uow: {
      async run(scope, fn) {
        // All or nothing, like a transaction: a refusal after a write would roll the write back.
        const snapshot = structuredClone({
          prefs: w.prefs,
          consent: w.consent,
          settings: w.settings,
          counts: [...w.counts],
          alerts: w.alerts,
          inbox: [...w.inbox],
          outbox: w.outbox,
          audit: w.audit,
        });
        const out = await fn(txFor(scope));
        const failed = typeof out === 'object' && out !== null && 'ok' in out && (out as { ok: boolean }).ok === false;
        if (failed) {
          w.prefs = snapshot.prefs;
          w.consent = snapshot.consent;
          w.settings = snapshot.settings;
          w.counts = new Map(snapshot.counts);
          w.alerts = snapshot.alerts;
          w.inbox = new Set(snapshot.inbox);
          w.outbox = snapshot.outbox;
          w.audit = snapshot.audit;
        }
        return out;
      },
    },
    denials: {
      async recordDenied(d) {
        w.denials.push(d);
      },
    },
    ids: { next: () => nextId() as Uuid },
    clock: { now: () => NOW },
    properties: {
      async facts(tenantId, ids) {
        return tenantId === TENANT ? w.facts.filter((f) => ids.includes(f.id)) : [];
      },
    },
    modules: { isEnabled: async () => w.moduleOn },
    plans: {
      enabledChannels: async () => w.planChannels,
      monthlyNotificationLimit: async () => w.limit,
    },
    members: {
      memberIdForUser: async ({ tenantId, propertyId, userId }) =>
        w.memberOf.get(`${tenantId}|${propertyId}|${userId}`) ?? null,
    },
    monitor: {
      count: (name, attrs) => w.monitor.push({ kind: 'count', name, attrs: { ...attrs } }),
      alert: (name, attrs) => w.monitor.push({ kind: 'alert', name, attrs: { ...attrs } }),
    },
  };
}

beforeEach(() => {
  w = {
    prefs: [],
    consent: [],
    settings: [],
    counts: new Map(),
    alerts: [],
    inbox: new Set(),
    outbox: [],
    audit: [],
    denials: [],
    monitor: [],
    facts: [
      { id: PROPERTY, name: 'Green', status: 'active', timezone: 'Asia/Kolkata', notificationTypes: TYPES_ALL },
      { id: OTHER_PROPERTY, name: 'Club', status: 'active', timezone: 'Asia/Kolkata', notificationTypes: TYPES_ALL },
    ],
    moduleOn: true,
    planChannels: ['in_app', 'email', 'whatsapp'],
    limit: 3,
    memberOf: new Map([[`${TENANT}|${PROPERTY}|${USER}`, MEMBER]]),
    backfill: [],
    backfillPages: 0,
  };
});

const entry = (
  v: { entries: readonly { type: string; channel: string; enabled: boolean }[] },
  type: string,
  channel: string,
) => v.entries.find((e) => e.type === type && e.channel === channel);

// ---------------------------------------------------------------- COM-06 preferences ----------------------------------------

describe('COM-06 / OQ-330 GET and PUT /me/notification-preferences (use case)', () => {
  it('COM-06: a consumer with a member in the active property reads the member matrix with the defaults (version 0)', async () => {
    const r = await new PreferenceService(deps()).get(actor('CONSUMER'), meta);
    if (!r.ok) throw new Error(r.error.code);
    expect(r.value.recipient).toEqual({ kind: 'member', propertyId: PROPERTY });
    expect(r.value.version).toBe(0);
    expect(r.value.entries).toHaveLength(preferenceTypesFor('member').length * 3);
    expect(entry(r.value, 'announcement', 'email')).toMatchObject({ enabled: true, locked: false });
    expect(entry(r.value, 'announcement', 'whatsapp')).toMatchObject({ enabled: false });
    expect(entry(r.value, 'invoice_posted', 'in_app')).toMatchObject({ enabled: true, locked: true });
    expect(r.value.whatsappConsent).toEqual({ granted: false, at: null });
  });

  it('COM-06: staff without a member in the property read the user matrix (staff types included)', async () => {
    w.memberOf.clear();
    const r = await new PreferenceService(deps()).get(actor('PROPERTY_MANAGER'), meta);
    if (!r.ok) throw new Error(r.error.code);
    expect(r.value.recipient).toEqual({ kind: 'user', propertyId: null });
    expect(entry(r.value, 'approval_needed', 'email')).toMatchObject({ enabled: true });
  });

  it('BR-ACC-01: without an active tenant the preferences are 404', async () => {
    const r = await new PreferenceService(deps()).get(actor('CONSUMER', { activeTenantId: null }), meta);
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
  });

  it('COM-06: a change is stored at version 1 and audited with the changed entries only', async () => {
    const s = new PreferenceService(deps());
    const r = await s.put(
      actor('CONSUMER'),
      { version: 0, changes: [{ type: 'announcement', channel: 'email', enabled: false }], whatsappConsent: null },
      meta,
    );
    if (!r.ok) throw new Error(r.error.code);
    expect(r.value.version).toBe(1);
    expect(entry(r.value, 'announcement', 'email')?.enabled).toBe(false);
    expect(w.audit).toHaveLength(1);
    expect(w.audit[0]).toMatchObject({
      action: 'communications.preferences.updated',
      entityType: 'notification_preference',
      tenantId: TENANT,
      propertyId: PROPERTY,
      before: { changed: [{ type: 'announcement', channel: 'email', enabled: true }] },
      after: { changed: [{ type: 'announcement', channel: 'email', enabled: false }], whatsappConsent: null },
    });
  });

  it('COM-06: a stale version is 409 VERSION_CONFLICT and nothing changes', async () => {
    const s = new PreferenceService(deps());
    await s.put(actor('CONSUMER'), { version: 0, changes: [], whatsappConsent: null }, meta);
    const r = await s.put(
      actor('CONSUMER'),
      { version: 0, changes: [{ type: 'announcement', channel: 'email', enabled: false }], whatsappConsent: null },
      meta,
    );
    expect(!r.ok && r.error.code).toBe('VERSION_CONFLICT');
    expect(w.prefs[0]?.version).toBe(1);
  });

  it('COM-06: in-app off for a financial type is 422 FINANCIAL_NOTICE_CHANNEL_REQUIRED; nothing is stored or audited', async () => {
    const r = await new PreferenceService(deps()).put(
      actor('CONSUMER'),
      { version: 0, changes: [{ type: 'payment_received', channel: 'in_app', enabled: false }], whatsappConsent: null },
      meta,
    );
    expect(!r.ok && r.error.code).toBe('FINANCIAL_NOTICE_CHANNEL_REQUIRED');
    expect(w.prefs).toHaveLength(0);
    expect(w.audit).toHaveLength(0);
  });

  it('OQ-330: WhatsApp on without a grant is 422 WHATSAPP_CONSENT_REQUIRED; with a grant the consent is recorded (append-only)', async () => {
    const s = new PreferenceService(deps());
    const on = [{ type: 'booking_confirmed', channel: 'whatsapp', enabled: true }];
    const refused = await s.put(actor('CONSUMER'), { version: 0, changes: on, whatsappConsent: null }, meta);
    expect(!refused.ok && refused.error.code).toBe('WHATSAPP_CONSENT_REQUIRED');
    expect(w.consent).toHaveLength(0);
    const r = await s.put(actor('CONSUMER'), { version: 0, changes: on, whatsappConsent: 'grant' }, meta);
    if (!r.ok) throw new Error(r.error.code);
    expect(entry(r.value, 'booking_confirmed', 'whatsapp')?.enabled).toBe(true);
    expect(r.value.whatsappConsent).toEqual({ granted: true, at: NOW.toISOString() });
    expect(w.consent).toEqual([
      { tenantId: TENANT, key: `member:${MEMBER}`, record: { action: 'granted', at: NOW }, source: 'me_preferences' },
    ]);
    expect(w.audit.at(-1)?.after).toMatchObject({ whatsappConsent: 'granted' });
  });

  it('OQ-330: a revoke records the withdrawal and turns every WhatsApp entry off', async () => {
    const s = new PreferenceService(deps());
    await s.put(
      actor('CONSUMER'),
      {
        version: 0,
        changes: [{ type: 'booking_confirmed', channel: 'whatsapp', enabled: true }],
        whatsappConsent: 'grant',
      },
      meta,
    );
    const r = await s.put(actor('CONSUMER'), { version: 1, changes: [], whatsappConsent: 'revoke' }, meta);
    if (!r.ok) throw new Error(r.error.code);
    expect(r.value.entries.filter((e) => e.channel === 'whatsapp').every((e) => !e.enabled)).toBe(true);
    expect(r.value.whatsappConsent.granted).toBe(false);
    expect(w.consent.map((c) => c.record.action)).toEqual(['granted', 'revoked']);
  });

  it('NFR-08: another tenant of the same user sees none of the first tenant’s preferences', async () => {
    const s = new PreferenceService(deps());
    await s.put(
      actor('CONSUMER'),
      { version: 0, changes: [{ type: 'announcement', channel: 'email', enabled: false }], whatsappConsent: null },
      meta,
    );
    const other = actor('PROPERTY_MANAGER', {
      activeTenantId: OTHER_TENANT,
      activePropertyId: null,
      grants: [{ role: 'TENANT_ADMIN', tenantId: OTHER_TENANT, propertyId: null } as Grant],
    });
    const r = await s.get(other, meta);
    if (!r.ok) throw new Error(r.error.code);
    expect(r.value.version).toBe(0);
    expect(entry(r.value, 'announcement', 'email')?.enabled).toBe(true);
  });
});

describe('OQ-330 / OQ-355 RecordedWhatsAppConsent (the consent port rebound from NoRecordedConsent)', () => {
  it('OQ-330: a user has consent once granted through their own preferences, and not after a revoke', async () => {
    w.memberOf.clear();
    const consent = new RecordedWhatsAppConsent(deps());
    expect(await consent.hasConsent(TENANT, USER)).toBe(false);
    const s = new PreferenceService(deps());
    await s.put(actor('PROPERTY_MANAGER'), { version: 0, changes: [], whatsappConsent: 'grant' }, meta);
    expect(await consent.hasConsent(TENANT, USER)).toBe(true);
    expect(await consent.hasConsent(OTHER_TENANT, USER)).toBe(false);
    await s.put(actor('PROPERTY_MANAGER'), { version: 1, changes: [], whatsappConsent: 'revoke' }, meta);
    expect(await consent.hasConsent(TENANT, USER)).toBe(false);
  });
});

// ---------------------------------------------------------------- COM-08 channel settings ----------------------------------------

describe('COM-08 GET and PUT /properties/{propertyId}/communication-settings (use case)', () => {
  it('COM-08: a property without a setting answers the default (in-app and email, version 0) and the plan channels', async () => {
    const r = await new ChannelSettingsService(deps()).get(actor('PROPERTY_MANAGER'), PROPERTY, meta);
    if (!r.ok) throw new Error(r.error.code);
    expect(r.value).toEqual({
      propertyId: PROPERTY,
      enabledChannels: ['in_app', 'email'],
      planChannels: ['in_app', 'email', 'whatsapp'],
      version: 0,
      updatedAt: null,
    });
  });

  it('COM-08: the tenant admin enables WhatsApp; the change is stored at version 1 and audited', async () => {
    const r = await new ChannelSettingsService(deps()).put(
      actor('TENANT_ADMIN'),
      PROPERTY,
      { version: 0, enabledChannels: ['email', 'whatsapp', 'in_app'] },
      meta,
    );
    if (!r.ok) throw new Error(r.error.code);
    expect(r.value).toMatchObject({ enabledChannels: ['in_app', 'email', 'whatsapp'], version: 1 });
    expect(w.audit[0]).toMatchObject({
      action: 'communications.channel-settings.updated',
      entityType: 'property_channel_setting',
      tenantId: TENANT,
      propertyId: PROPERTY,
      before: { enabledChannels: ['in_app', 'email'] },
      after: { enabledChannels: ['in_app', 'email', 'whatsapp'] },
    });
  });

  it('COM-08: a stale version is 409 VERSION_CONFLICT', async () => {
    const s = new ChannelSettingsService(deps());
    await s.put(actor('TENANT_ADMIN'), PROPERTY, { version: 0, enabledChannels: ['in_app', 'email'] }, meta);
    const r = await s.put(actor('TENANT_ADMIN'), PROPERTY, { version: 0, enabledChannels: ['in_app'] }, meta);
    expect(!r.ok && r.error.code).toBe('VERSION_CONFLICT');
  });

  it('COM-08: a channel the plan does not include is 422 CHANNEL_NOT_IN_PLAN; in-app off is 422 FINANCIAL_NOTICE_CHANNEL_REQUIRED', async () => {
    w.planChannels = ['in_app', 'email'];
    const s = new ChannelSettingsService(deps());
    const a = await s.put(
      actor('TENANT_ADMIN'),
      PROPERTY,
      { version: 0, enabledChannels: ['in_app', 'whatsapp'] },
      meta,
    );
    expect(!a.ok && a.error.code).toBe('CHANNEL_NOT_IN_PLAN');
    const b = await s.put(actor('TENANT_ADMIN'), PROPERTY, { version: 0, enabledChannels: ['email'] }, meta);
    expect(!b.ok && b.error.code).toBe('FINANCIAL_NOTICE_CHANNEL_REQUIRED');
    expect(w.settings).toHaveLength(0);
  });

  it('COM-08: accountant, front desk, auditor and consumer are 403 FORBIDDEN', async () => {
    for (const role of ['ACCOUNTANT', 'FRONT_DESK', 'AUDITOR', 'CONSUMER'] as const) {
      const r = await new ChannelSettingsService(deps()).get(actor(role), PROPERTY, meta);
      expect(!r.ok && r.error.code, role).toBe('FORBIDDEN');
    }
  });

  it('BR-ACC-01: another property of the tenant or an unknown property is 404 and the attempt is logged', async () => {
    const s = new ChannelSettingsService(deps());
    const r = await s.get(actor('PROPERTY_MANAGER'), OTHER_PROPERTY, meta);
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    expect(w.denials).toHaveLength(1);
    const u = await s.put(actor('TENANT_ADMIN'), ID(99), { version: 0, enabledChannels: ['in_app'] }, meta);
    expect(!u.ok && u.error.code).toBe('NOT_FOUND');
    expect(w.denials).toHaveLength(2);
  });

  it('ORG-04 / ORG-07: the module disabled is 403 MODULE_DISABLED; an archived property is 422 PROPERTY_ARCHIVED on write', async () => {
    w.moduleOn = false;
    const s = new ChannelSettingsService(deps());
    const r = await s.get(actor('TENANT_ADMIN'), PROPERTY, meta);
    expect(!r.ok && r.error.code).toBe('MODULE_DISABLED');
    w.moduleOn = true;
    w.facts[0] = { ...w.facts[0]!, status: 'archived' };
    const u = await s.put(actor('TENANT_ADMIN'), PROPERTY, { version: 0, enabledChannels: ['in_app'] }, meta);
    expect(!u.ok && u.error.code).toBe('PROPERTY_ARCHIVED');
  });
});

// ---------------------------------------------------------------- BR-COM-06 metering ----------------------------------------

describe('BR-COM-06 / OQ-336 metering (UsageService)', () => {
  it('OQ-336: an in-app item is not counted; an accepted email or WhatsApp message is, per Asia/Kolkata month and channel', async () => {
    const u = new UsageService(deps());
    expect(await u.recordAccepted({ tenantId: TENANT, channel: 'in_app', at: NOW })).toEqual({
      counted: false,
      total: 0,
      alerted: false,
    });
    expect(await u.recordAccepted({ tenantId: TENANT, channel: 'email', at: NOW })).toMatchObject({
      counted: true,
      total: 1,
    });
    await u.recordAccepted({ tenantId: TENANT, channel: 'whatsapp', at: NOW });
    expect(w.counts.get(`${TENANT}|2026-12|email`)).toBe(1);
    expect(w.counts.get(`${TENANT}|2026-12|whatsapp`)).toBe(1);
    expect([...w.counts.keys()].some((k) => k.endsWith('in_app'))).toBe(false);
  });

  it('BR-COM-06: crossing 100% raises one alert: the marker, the ops alert and communications.usage.plan-limit-reached.v1, once a month', async () => {
    const u = new UsageService(deps());
    const results = [];
    for (let i = 0; i < 5; i++) results.push(await u.recordAccepted({ tenantId: TENANT, channel: 'email', at: NOW }));
    expect(results.map((r) => r.alerted)).toEqual([false, false, true, false, false]);
    expect(w.alerts).toHaveLength(1);
    expect(w.alerts[0]?.marker).toMatchObject({ usageMonth: '2026-12', limit: 3, totalAtAlert: 3, alertedAt: NOW });
    expect(w.outbox).toEqual([
      {
        type: CommunicationsEvents.PlanLimitReached,
        tenantId: TENANT,
        propertyId: null,
        aggregateId: w.alerts[0]?.marker.id,
        payload: { usageMonth: '2026-12', limitCount: 3, totalCount: 3 },
      },
    ]);
    expect(w.monitor.filter((m) => m.kind === 'alert')).toEqual([
      { kind: 'alert', name: 'notification_plan_limit_reached', attrs: { tenantId: TENANT, usageMonth: '2026-12' } },
    ]);
    // Transactional messages are never blocked: counting goes on past the limit.
    expect(results.at(-1)).toMatchObject({ counted: true, total: 5 });
  });

  it('BR-COM-06: a new month starts from zero and may alert again', async () => {
    const u = new UsageService(deps());
    for (let i = 0; i < 3; i++) await u.recordAccepted({ tenantId: TENANT, channel: 'email', at: NOW });
    const next = new Date('2026-12-31T18:30:00.000Z');
    const r = await u.recordAccepted({ tenantId: TENANT, channel: 'email', at: next });
    expect(r).toMatchObject({ total: 1, alerted: false });
    expect(w.alerts).toHaveLength(1);
  });

  it('OQ-336: a plan without a limit never alerts and is never exhausted', async () => {
    w.limit = null;
    const u = new UsageService(deps());
    for (let i = 0; i < 5; i++) await u.recordAccepted({ tenantId: TENANT, channel: 'email', at: NOW });
    expect(w.alerts).toHaveLength(0);
    expect(await u.isAnnouncementQuotaExhausted(TENANT, NOW)).toBe(false);
  });

  it('OQ-336: isAnnouncementQuotaExhausted is false below 100% and true at 100% of the month', async () => {
    const u = new UsageService(deps());
    await u.recordAccepted({ tenantId: TENANT, channel: 'email', at: NOW });
    await u.recordAccepted({ tenantId: TENANT, channel: 'whatsapp', at: NOW });
    expect(await u.isAnnouncementQuotaExhausted(TENANT, NOW)).toBe(false);
    await u.recordAccepted({ tenantId: TENANT, channel: 'email', at: NOW });
    expect(await u.isAnnouncementQuotaExhausted(TENANT, NOW)).toBe(true);
    expect(await u.isAnnouncementQuotaExhausted(OTHER_TENANT, NOW)).toBe(false);
  });

  it('BR-COM-06: GET /tenant/notification-usage answers the month, the limit, the counts per channel and the alert (tenant admin)', async () => {
    const u = new UsageService(deps());
    for (let i = 0; i < 3; i++) await u.recordAccepted({ tenantId: TENANT, channel: 'email', at: NOW });
    await u.recordAccepted({ tenantId: TENANT, channel: 'whatsapp', at: NOW });
    const r = await u.get(actor('TENANT_ADMIN'), {}, meta);
    if (!r.ok) throw new Error(r.error.code);
    expect(r.value).toEqual({
      usageMonth: '2026-12',
      timeZone: 'Asia/Kolkata',
      limit: 3,
      total: 4,
      percent: 133,
      quotaExhausted: true,
      byChannel: [
        { channel: 'email', count: 3 },
        { channel: 'whatsapp', count: 1 },
      ],
      alertedAt: NOW.toISOString(),
    });
    const past = await u.get(actor('TENANT_ADMIN'), { usageMonth: '2026-11' }, meta);
    expect(past.ok && past.value).toMatchObject({ usageMonth: '2026-11', total: 0, byChannel: [], alertedAt: null });
  });

  it('BR-COM-06: only the tenant admin reads the usage; others are 403 FORBIDDEN', async () => {
    for (const role of ['PROPERTY_MANAGER', 'ACCOUNTANT', 'AUDITOR', 'CONSUMER'] as const) {
      const r = await new UsageService(deps()).get(actor(role), {}, meta);
      expect(!r.ok && r.error.code, role).toBe('FORBIDDEN');
    }
  });
});

// ---------------------------------------------------------------- OQ-329 seeding and mirror ----------------------------------------

describe('OQ-329 PreferenceSeeder (residency events into Communications)', () => {
  const created = (eventId: string, legacy: { email: boolean; sms: boolean; push: boolean } | null) => ({
    consumer: 'communications.preferences-seeder',
    eventId,
    tenantId: TENANT,
    propertyId: PROPERTY,
    memberId: MEMBER,
    legacy,
  });

  it('OQ-329: residency.member.created.v1 seeds the member matrix with the I2 email flag; a redelivery writes nothing', async () => {
    const s = new PreferenceSeeder(deps());
    const r = await s.memberCreated(created(ID(500), { email: false, sms: true, push: true }));
    expect(r).toEqual({ ok: true, value: { duplicate: false, seeded: true } });
    expect(w.prefs).toHaveLength(1);
    expect(w.prefs[0]).toMatchObject({ key: `member:${MEMBER}`, propertyId: PROPERTY, version: 1 });
    expect(w.prefs[0]!.entries.filter((e) => e.channel === 'email').every((e) => !e.enabled)).toBe(true);
    expect(w.audit.map((a) => a.action)).toEqual(['communications.preferences.seeded']);
    const again = await s.memberCreated(created(ID(500), { email: true, sms: false, push: false }));
    expect(again).toEqual({ ok: true, value: { duplicate: true, seeded: false } });
    expect(w.prefs).toHaveLength(1);
    expect(w.audit).toHaveLength(1);
  });

  it('OQ-329: a member whose preferences exist already is left as it is (another event seeded them first)', async () => {
    const s = new PreferenceSeeder(deps());
    await s.memberCreated(created(ID(501), null));
    const r = await s.memberCreated(created(ID(502), { email: false, sms: false, push: false }));
    expect(r).toEqual({ ok: true, value: { duplicate: false, seeded: false } });
    expect(w.prefs[0]!.entries.filter((e) => e.channel === 'email').every((e) => e.enabled)).toBe(true);
  });

  const changed = (eventId: string, memberVersion: number, before: boolean, after: boolean) => ({
    consumer: 'communications.preferences-mirror',
    eventId,
    tenantId: TENANT,
    propertyId: PROPERTY,
    memberId: MEMBER,
    memberVersion,
    before: { email: before, sms: false, push: true },
    after: { email: after, sms: true, push: true },
  });

  it('OQ-329: an I2 email change is mirrored to every email entry at the next version; a stale or repeated one changes nothing', async () => {
    const s = new PreferenceSeeder(deps());
    await s.memberCreated(created(ID(510), null));
    expect(await s.legacyPrefsChanged(changed(ID(511), 3, true, false))).toEqual({
      ok: true,
      value: { duplicate: false, applied: true },
    });
    expect(w.prefs[0]).toMatchObject({ version: 2, mirrored: 3 });
    expect(w.prefs[0]!.entries.filter((e) => e.channel === 'email').every((e) => !e.enabled)).toBe(true);
    // An older member version arriving late does not undo the newer one.
    expect(await s.legacyPrefsChanged(changed(ID(512), 2, false, true))).toEqual({
      ok: true,
      value: { duplicate: false, applied: false },
    });
    expect(await s.legacyPrefsChanged(changed(ID(511), 3, true, false))).toEqual({
      ok: true,
      value: { duplicate: true, applied: false },
    });
    expect(w.prefs[0]).toMatchObject({ version: 2, mirrored: 3 });
    expect(w.audit.map((a) => a.action)).toEqual([
      'communications.preferences.seeded',
      'communications.preferences.mirrored',
    ]);
  });

  it('OQ-329: a mirror that arrives before the member was seeded seeds the matrix with the new flags', async () => {
    const s = new PreferenceSeeder(deps());
    await s.legacyPrefsChanged(changed(ID(520), 2, true, false));
    expect(w.prefs[0]).toMatchObject({ version: 1, mirrored: 2 });
    expect(w.prefs[0]!.entries.filter((e) => e.channel === 'email').every((e) => !e.enabled)).toBe(true);
    const r = await s.memberCreated(created(ID(521), { email: true, sms: false, push: false }));
    expect(r.ok && r.value.seeded).toBe(false);
  });

  it('NFR-08: the seeder writes under the event’s tenant only', async () => {
    const s = new PreferenceSeeder(deps());
    await s.memberCreated({ ...created(ID(530), null), tenantId: OTHER_TENANT });
    expect(w.prefs.map((p) => p.tenantId)).toEqual([OTHER_TENANT]);
    const r = await new PreferenceService(deps()).get(actor('CONSUMER'), meta);
    expect(r.ok && r.value.version).toBe(0);
  });
});

// ---- proposed (kills M33, M42): append to packages/application/communications/src/settings.test.ts
describe('BR-COM-06 / OQ-329 proposed edge cases', () => {
  it('BR-COM-06: one alert per tenant and month even when the plan limit rises mid-month and is crossed again', async () => {
    const u = new UsageService(deps());
    w.limit = 2;
    for (let i = 0; i < 2; i++) await u.recordAccepted({ tenantId: TENANT, channel: 'email', at: NOW });
    expect(w.alerts).toHaveLength(1);
    w.limit = 4; // plan upgraded mid-month
    const outs = [];
    for (let i = 0; i < 2; i++) outs.push(await u.recordAccepted({ tenantId: TENANT, channel: 'email', at: NOW }));
    expect(outs.map((o) => o.alerted)).toEqual([false, false]);
    expect(w.outbox.filter((e) => e.type === CommunicationsEvents.PlanLimitReached)).toHaveLength(1);
    expect(w.monitor.filter((m) => m.kind === 'alert')).toHaveLength(1);
  });

  it('OQ-329: a prefs-changed event whose email flag did not change (sms or push only) changes nothing and bumps no version', async () => {
    const s = new PreferenceSeeder(deps());
    const base = {
      consumer: 'communications.preferences-mirror',
      tenantId: TENANT,
      propertyId: PROPERTY,
      memberId: MEMBER,
    };
    await s.memberCreated({ ...base, consumer: 'communications.preferences-seeder', eventId: ID(7001), legacy: null });
    const r = await s.legacyPrefsChanged({
      ...base,
      eventId: ID(7002),
      memberVersion: 2,
      before: { email: true, sms: false, push: true },
      after: { email: true, sms: true, push: true },
    });
    expect(r).toEqual({ ok: true, value: { duplicate: false, applied: false } });
    expect(w.prefs[0]?.version).toBe(1);
    expect(w.audit.filter((a) => a.action === 'communications.preferences.mirrored')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- I7 slice 2 fix pass (owner rulings R14 to R17) ----------------

describe('R16 / OQ-361 a direct save makes the set authoritative (later I2 mirrors are ignored)', () => {
  const base = { tenantId: TENANT, propertyId: PROPERTY, memberId: MEMBER };
  const off = [{ type: 'announcement', channel: 'email', enabled: false }] as const;

  it('R16 / OQ-329: a mirror of an older profile edit delivered after the member set announcement/email off leaves the newer choice', async () => {
    const s = new PreferenceSeeder(deps());
    await s.memberCreated({
      ...base,
      consumer: 'communications.preferences-seeder',
      eventId: ID(8001),
      legacy: { email: false, sms: false, push: true },
    });
    // t1: the member edits the profile (email false -> true, member v2); the event is delayed.
    // t2: the member turns announcement email off through COM-06.
    const put = await new PreferenceService(deps()).put(
      actor('CONSUMER'),
      { version: 1, changes: [...off], whatsappConsent: null },
      meta,
    );
    expect(put.ok).toBe(true);
    // t3: the delayed t1 mirror arrives.
    const late = await s.legacyPrefsChanged({
      ...base,
      consumer: 'communications.preferences-mirror',
      eventId: ID(8002),
      memberVersion: 2,
      before: { email: false, sms: false, push: true },
      after: { email: true, sms: false, push: true },
    });
    expect(late).toEqual({ ok: true, value: { duplicate: false, applied: false } });
    const view = await new PreferenceService(deps()).get(actor('CONSUMER'), meta);
    expect(view.ok && entry(view.value, 'announcement', 'email')?.enabled).toBe(false);
    expect(view.ok && view.value.version).toBe(2);
  });

  it('R16 / OQ-361: in order, an I2 email toggle after a direct save changes nothing (no version, no audit)', async () => {
    const s = new PreferenceSeeder(deps());
    await s.memberCreated({ ...base, consumer: 'communications.preferences-seeder', eventId: ID(8101), legacy: null });
    const put = await new PreferenceService(deps()).put(
      actor('CONSUMER'),
      { version: 1, changes: [...off], whatsappConsent: null },
      meta,
    );
    expect(put.ok).toBe(true);
    expect(w.prefs[0]?.directEditedAt).toEqual(NOW);
    const r = await s.legacyPrefsChanged({
      ...base,
      consumer: 'communications.preferences-mirror',
      eventId: ID(8102),
      memberVersion: 3,
      before: { email: true, sms: false, push: true },
      after: { email: false, sms: false, push: true },
    });
    expect(r).toEqual({ ok: true, value: { duplicate: false, applied: false } });
    expect(w.prefs[0]).toMatchObject({ version: 2, directEditedAt: NOW });
    expect(w.prefs[0]!.entries.find((e) => e.type === 'booking_confirmed' && e.channel === 'email')?.enabled).toBe(
      true,
    );
    expect(w.audit.filter((a) => a.action === 'communications.preferences.mirrored')).toHaveLength(0);
  });

  it('R16 / OQ-361: a seed (member.created or backfill) after a direct save changes nothing', async () => {
    const put = await new PreferenceService(deps()).put(
      actor('CONSUMER'),
      { version: 0, changes: [...off], whatsappConsent: null },
      meta,
    );
    expect(put.ok).toBe(true);
    const r = await new PreferenceSeeder(deps()).memberCreated({
      ...base,
      consumer: 'communications.preferences-seeder',
      eventId: ID(8201),
      legacy: { email: false, sms: false, push: false },
    });
    expect(r).toEqual({ ok: true, value: { duplicate: false, seeded: false } });
    expect(w.prefs[0]).toMatchObject({ version: 1, directEditedAt: NOW });
  });

  it('R16 / OQ-361: seeding and mirroring never mark a set authoritative', async () => {
    const s = new PreferenceSeeder(deps());
    await s.memberCreated({ ...base, consumer: 'communications.preferences-seeder', eventId: ID(8301), legacy: null });
    await s.legacyPrefsChanged({
      ...base,
      consumer: 'communications.preferences-mirror',
      eventId: ID(8302),
      memberVersion: 2,
      before: { email: true, sms: false, push: true },
      after: { email: false, sms: false, push: true },
    });
    expect(w.prefs[0]).toMatchObject({ version: 2, mirrored: 2, directEditedAt: null });
  });
});

describe('R17 / OQ-362 metering: at or above the limit, the marker is the only guard', () => {
  it('R17 / OQ-362: no month lock is taken; the send that reaches the limit alerts once', async () => {
    const u = new UsageService(deps());
    const outs = [];
    for (let i = 0; i < 4; i++) outs.push(await u.recordAccepted({ tenantId: TENANT, channel: 'email', at: NOW }));
    expect(outs.map((o) => o.alerted)).toEqual([false, false, true, false]);
    expect(w.alerts).toHaveLength(1);
  });

  it('R17 / OQ-362: a plan downgraded mid-month below the month total alerts once, on the next send', async () => {
    const u = new UsageService(deps());
    w.limit = 10;
    for (let i = 0; i < 6; i++) await u.recordAccepted({ tenantId: TENANT, channel: 'email', at: NOW });
    expect(w.alerts).toHaveLength(0);
    w.limit = 5; // downgrade: the tenant is already above the new limit
    const first = await u.recordAccepted({ tenantId: TENANT, channel: 'whatsapp', at: NOW });
    const second = await u.recordAccepted({ tenantId: TENANT, channel: 'email', at: NOW });
    expect([first.alerted, second.alerted]).toEqual([true, false]);
    expect(w.alerts.map((a) => a.marker)).toMatchObject([{ limit: 5, totalAtAlert: 7 }]);
    expect(w.outbox.filter((e) => e.type === CommunicationsEvents.PlanLimitReached)).toHaveLength(1);
    expect(w.monitor.filter((m) => m.kind === 'alert')).toHaveLength(1);
  });
});

describe('R14 m3 a consumer without a member in an active property', () => {
  it('R14 m3: a consumer with no active property is 422 ACTIVE_PROPERTY_REQUIRED on GET and PUT (no user-scoped matrix)', async () => {
    const s = new PreferenceService(deps());
    const c = actor('CONSUMER', { activePropertyId: null });
    const g = await s.get(c, meta);
    expect(!g.ok && g.error.code).toBe('ACTIVE_PROPERTY_REQUIRED');
    const p = await s.put(c, { version: 0, changes: [], whatsappConsent: null }, meta);
    expect(!p.ok && p.error.code).toBe('ACTIVE_PROPERTY_REQUIRED');
    expect(w.prefs).toHaveLength(0);
  });

  it('R14 m3: a consumer whose active property holds no member of theirs is 422 ACTIVE_PROPERTY_REQUIRED', async () => {
    w.memberOf.clear();
    const g = await new PreferenceService(deps()).get(actor('CONSUMER'), meta);
    expect(!g.ok && g.error.code).toBe('ACTIVE_PROPERTY_REQUIRED');
  });

  it('R14 m3: staff without an active property still read their own user matrix', async () => {
    const g = await new PreferenceService(deps()).get(actor('TENANT_ADMIN', { activePropertyId: null }), meta);
    expect(g.ok && g.value.recipient).toEqual({ kind: 'user', propertyId: null });
  });
});

describe('R14 m4 RecordedWhatsAppConsent reads the member or the user recipient', () => {
  it('R14 m4: a staff user who is also a resident and consented as the member has consent in that property', async () => {
    const s = new PreferenceService(deps());
    const r = await s.put(actor('CONSUMER'), { version: 0, changes: [], whatsappConsent: 'grant' }, meta);
    expect(r.ok && r.value.recipient.kind).toBe('member');
    const consent = new RecordedWhatsAppConsent(deps());
    expect(await consent.hasConsent(TENANT, USER, PROPERTY)).toBe(true);
    expect(await consent.hasConsent(TENANT, USER, OTHER_PROPERTY)).toBe(false);
    expect(await consent.hasConsent(TENANT, USER, null)).toBe(false);
    expect(await consent.hasConsent(OTHER_TENANT, USER, PROPERTY)).toBe(false);
  });
});

describe('R14 m6 the consent source seed is not on the public use case', () => {
  it('R14 m6: the API use case records me_preferences even if a caller passes a fourth argument', async () => {
    const s = new PreferenceService(deps());
    await (s.put as (...a: unknown[]) => Promise<unknown>)(
      actor('CONSUMER'),
      { version: 0, changes: [], whatsappConsent: 'grant' },
      meta,
      'seed',
    );
    expect(w.consent.map((c) => c.source)).toEqual(['me_preferences']);
  });

  it('R14 m6: only an instance built for the seed composition records source seed', async () => {
    const s = new PreferenceService(deps(), { consentSource: 'seed' });
    await s.put(actor('CONSUMER'), { version: 0, changes: [], whatsappConsent: 'grant' }, meta);
    expect(w.consent.map((c) => c.source)).toEqual(['seed']);
  });
});

describe('R14 m7 the usage read', () => {
  it('R14 m7: the usage read needs tenant.settings read and the tenant admin role: property manager and accountant (read holders) are 403', async () => {
    for (const role of ['PROPERTY_MANAGER', 'ACCOUNTANT'] as const) {
      const r = await new UsageService(deps()).get(actor(role), {}, meta);
      expect(!r.ok && r.error, role).toMatchObject({ code: 'FORBIDDEN' });
    }
    const ok = await new UsageService(deps()).get(actor('TENANT_ADMIN'), {}, meta);
    expect(ok.ok).toBe(true);
  });
});

describe('R15 / OQ-360 PreferenceBackfill (members created before slice 2)', () => {
  const M1 = ID(9101);
  const M2 = ID(9102);
  const M3 = ID(9103);
  const source = {
    async membersForPreferenceBackfill(input: { tenantId: string; after: string | null; limit: number }) {
      w.backfillPages += 1;
      const items = w.backfill
        .filter((m) => m.tenantId === input.tenantId && (input.after === null || m.memberId > input.after))
        .sort((a, b) => (a.memberId < b.memberId ? -1 : 1))
        .slice(0, input.limit)
        .map(({ tenantId: _t, ...m }) => m);
      return { items, next: items.length === input.limit ? (items.at(-1)?.memberId ?? null) : null };
    },
  };
  const backfill = () => new PreferenceBackfill({ uow: deps().uow, residency: source }, { pageSize: 2 });
  beforeEach(() => {
    w.backfill = [
      {
        tenantId: TENANT,
        memberId: M1,
        propertyId: PROPERTY,
        notificationPrefs: { email: false, sms: false, push: true },
        version: 4,
      },
      {
        tenantId: TENANT,
        memberId: M2,
        propertyId: PROPERTY,
        notificationPrefs: { email: true, sms: false, push: true },
        version: 1,
      },
      {
        tenantId: TENANT,
        memberId: M3,
        propertyId: OTHER_PROPERTY,
        notificationPrefs: { email: true, sms: true, push: true },
        version: 2,
      },
      {
        tenantId: OTHER_TENANT,
        memberId: ID(9201),
        propertyId: PROPERTY,
        notificationPrefs: { email: true, sms: false, push: true },
        version: 1,
      },
    ];
  });

  it('R15 / OQ-360: a pre-existing member with the I2 email flag off is seeded with every email entry off; pages are keyset', async () => {
    const r = await backfill().run(TENANT);
    expect(r).toEqual({ alreadyDone: false, seeded: 3, pages: 2 });
    const m1 = w.prefs.find((p) => p.key === `member:${M1}`);
    expect(m1).toMatchObject({ tenantId: TENANT, propertyId: PROPERTY, version: 1, mirrored: 4, directEditedAt: null });
    expect(m1!.entries.filter((e) => e.channel === 'email').every((e) => !e.enabled)).toBe(true);
    expect(
      w.prefs
        .find((p) => p.key === `member:${M2}`)!
        .entries.filter((e) => e.channel === 'email')
        .every((e) => e.enabled),
    ).toBe(true);
    expect(w.prefs.find((p) => p.key === `member:${M3}`)?.propertyId).toBe(OTHER_PROPERTY);
    expect(w.inbox.has(`${PREFERENCE_BACKFILL_CONSUMER}|${M1}`)).toBe(true);
  });

  it('R15 / OQ-360: a rerun adds nothing and reads no page (the tenant is marked done)', async () => {
    await backfill().run(TENANT);
    const rows = structuredClone(w.prefs);
    const audits = w.audit.length;
    const pages = w.backfillPages;
    const again = await backfill().run(TENANT);
    expect(again).toEqual({ alreadyDone: true, seeded: 0, pages: 0 });
    expect(w.prefs).toEqual(rows);
    expect(w.audit).toHaveLength(audits);
    expect(w.backfillPages).toBe(pages);
  });

  it('R15 / OQ-360: an interrupted run resumes without duplicates (per-member inbox rows make each seed once)', async () => {
    await new PreferenceSeeder(deps()).memberCreated({
      consumer: PREFERENCE_BACKFILL_CONSUMER,
      eventId: M1,
      tenantId: TENANT,
      propertyId: PROPERTY,
      memberId: M1,
      legacy: { email: false, sms: false, push: true },
      memberVersion: 4,
    });
    const r = await backfill().run(TENANT);
    expect(r).toMatchObject({ seeded: 2 });
    expect(w.audit.filter((a) => a.action === 'communications.preferences.seeded')).toHaveLength(3);
  });

  it('R15 / OQ-360: a later real residency.member.created.v1 for a backfilled member is a no-op; a member seeded already is left', async () => {
    await new PreferenceSeeder(deps()).memberCreated({
      consumer: 'communications.preferences-seeder',
      eventId: ID(9301),
      tenantId: TENANT,
      propertyId: PROPERTY,
      memberId: M2,
      legacy: { email: false, sms: false, push: false },
    });
    await backfill().run(TENANT);
    expect(
      w.prefs
        .find((p) => p.key === `member:${M2}`)!
        .entries.filter((e) => e.channel === 'email')
        .every((e) => !e.enabled),
    ).toBe(true);
    const late = await new PreferenceSeeder(deps()).memberCreated({
      consumer: 'communications.preferences-seeder',
      eventId: ID(9302),
      tenantId: TENANT,
      propertyId: PROPERTY,
      memberId: M1,
      legacy: { email: true, sms: false, push: true },
    });
    expect(late).toEqual({ ok: true, value: { duplicate: false, seeded: false } });
  });

  it('R15 / OQ-360: the backfill records the member version, so an older in-flight mirror changes nothing', async () => {
    await backfill().run(TENANT);
    const r = await new PreferenceSeeder(deps()).legacyPrefsChanged({
      consumer: 'communications.preferences-mirror',
      eventId: ID(9401),
      tenantId: TENANT,
      propertyId: PROPERTY,
      memberId: M1,
      memberVersion: 3,
      before: { email: true, sms: false, push: true },
      after: { email: true, sms: true, push: true },
    });
    expect(r.ok && r.value.applied).toBe(false);
  });

  it('NFR-08: the backfill of one tenant writes that tenant only', async () => {
    await backfill().run(OTHER_TENANT);
    expect(w.prefs.map((p) => [p.tenantId, p.key])).toEqual([[OTHER_TENANT, `member:${ID(9201)}`]]);
  });
});

// ---------------------------------------------------------------- COM-09 quiet hours (I7 slice 8) ------------------------------

describe('COM-09 GET and PUT /properties/{propertyId}/communication-settings with quiet hours (use case, flag com.quiet_hours)', () => {
  let flag = true;
  let releases: { propertyId: string | null; which: QuietHoldRelease }[] = [];
  /** R54: the end each move was made to (null: released now), and the held rows the fake store moves. */
  let untils: (Date | null)[] = [];
  let heldRows: MovedHold[] = [];
  /** The settings ports with the flag, a channel-setting store that keeps the quiet hours, and the hold store's releases. */
  function quietDeps(): CommunicationsSettingsDeps {
    const base = deps();
    return {
      ...base,
      quietHoursFlag: { isOn: async () => flag },
      uow: {
        run: <T>(scope: CommunicationsScope, fn: (tx: CommunicationsSettingsTx) => Promise<T>) =>
          base.uow.run(scope, (tx) => {
            const rowOf = (id: string) => w.settings.find((x) => x.tenantId === scope.tenantId && x.row.id === id);
            return fn({
              ...tx,
              channelSettings: {
                get: (o) => tx.channelSettings.get(o),
                insert: async (id, channels, quietHours) => {
                  const saved = await tx.channelSettings.insert(id, channels);
                  const s = saved && rowOf(saved.id);
                  if (s && quietHours) s.row = { ...s.row, quietHours };
                  return s ? { ...s.row } : saved;
                },
                update: async (id, channels, expected, quietHours) => {
                  const saved = await tx.channelSettings.update(id, channels, expected);
                  const s = saved && rowOf(saved.id);
                  if (s && quietHours) s.row = { ...s.row, quietHours };
                  return s ? { ...s.row } : saved;
                },
              },
              quietHolds: {
                hold: async () => true,
                release: async () => {
                  throw new Error('R54: the PUT moves holds (move), it never calls the count-only release');
                },
                move: async (now, which, until) => {
                  releases.push({ propertyId: scope.propertyId ?? null, which });
                  untils.push(until);
                  return heldRows.map((r) => ({ ...r, notBefore: until ?? now }));
                },
              },
            });
          }),
      },
    };
  }
  const svc = () => new ChannelSettingsService(quietDeps());
  const ta = actor('TENANT_ADMIN');
  const night = { enabled: true, start: '22:00', end: '07:00' };

  beforeEach(() => {
    flag = true;
    releases = [];
    untils = [];
    heldRows = [];
  });

  it('COM-09 / OQ-325: flag on: GET adds the quiet hours, the default 22:00 to 07:00 off (version 0)', async () => {
    const r = await svc().get(actor('PROPERTY_MANAGER'), PROPERTY, meta);
    if (!r.ok) throw new Error(r.error.code);
    expect(r.value).toEqual({
      propertyId: PROPERTY,
      enabledChannels: ['in_app', 'email'],
      planChannels: ['in_app', 'email', 'whatsapp'],
      version: 0,
      updatedAt: null,
      quietHours: { enabled: false, start: '22:00', end: '07:00' },
    });
  });

  it('COM-09 / Q-12: flag off: GET has no quiet-hours field (as before); a PUT that sets them is 404 FEATURE_DISABLED and writes nothing', async () => {
    flag = false;
    const g = await svc().get(ta, PROPERTY, meta);
    expect(g.ok && 'quietHours' in g.value).toBe(false);
    const r = await svc().put(
      ta,
      PROPERTY,
      { version: 0, enabledChannels: ['in_app', 'email'], quietHours: night },
      meta,
    );
    expect(!r.ok && [r.error.code, r.error.details]).toEqual(['FEATURE_DISABLED', [{ field: 'quietHours' }]]);
    expect([w.settings, w.audit, releases]).toEqual([[], [], []]);
    const plain = await svc().put(ta, PROPERTY, { version: 0, enabledChannels: ['in_app', 'email'] }, meta);
    expect(plain.ok && 'quietHours' in plain.value).toBe(false);
  });

  it('COM-09: the tenant admin sets 22:00 to 07:00 on; stored with the version, audited before and after, held messages released', async () => {
    const r = await svc().put(
      ta,
      PROPERTY,
      { version: 0, enabledChannels: ['in_app', 'email'], quietHours: night },
      meta,
    );
    if (!r.ok) throw new Error(r.error.code);
    expect(r.value).toMatchObject({ version: 1, quietHours: night });
    expect(w.audit[0]).toMatchObject({
      action: 'communications.channel-settings.updated',
      before: { enabledChannels: ['in_app', 'email'], quietHours: { enabled: false, start: '22:00', end: '07:00' } },
      after: { enabledChannels: ['in_app', 'email'], quietHours: night },
    });
    expect(releases).toEqual([{ propertyId: PROPERTY, which: { kind: 'property', propertyId: PROPERTY } }]);
    const g = await svc().get(actor('PROPERTY_MANAGER'), PROPERTY, meta);
    expect(g.ok && g.value.quietHours).toEqual(night);
  });

  it('COM-09 / OQ-452: the property manager edits the window; a PUT that leaves the quiet hours as they are releases nothing', async () => {
    await svc().put(ta, PROPERTY, { version: 0, enabledChannels: ['in_app', 'email'], quietHours: night }, meta);
    releases = [];
    const pm = actor('PROPERTY_MANAGER');
    const same = await svc().put(pm, PROPERTY, { version: 1, enabledChannels: ['in_app'], quietHours: night }, meta);
    expect(same.ok).toBe(true);
    const keep = await svc().put(pm, PROPERTY, { version: 2, enabledChannels: ['in_app', 'email'] }, meta);
    expect(keep.ok && keep.value.quietHours).toEqual(night);
    expect(releases).toEqual([]);
    const edit = await svc().put(
      pm,
      PROPERTY,
      { version: 3, enabledChannels: ['in_app', 'email'], quietHours: { enabled: true, start: '23:00', end: '06:00' } },
      meta,
    );
    expect(edit.ok && edit.value).toMatchObject({ version: 4, quietHours: { start: '23:00', end: '06:00' } });
    expect(releases).toHaveLength(1);
  });

  it('COM-09: validation: start equal to end and a bad HH:MM are VALIDATION_FAILED (the domain rule), nothing written', async () => {
    for (const quietHours of [
      { enabled: true, start: '22:00', end: '22:00' },
      { enabled: true, start: '25:00', end: '07:00' },
      { enabled: false, start: '22:00', end: '7:00' },
    ]) {
      const r = await svc().put(ta, PROPERTY, { version: 0, enabledChannels: ['in_app', 'email'], quietHours }, meta);
      expect(!r.ok && r.error.code, JSON.stringify(quietHours)).toBe('VALIDATION_FAILED');
    }
    expect(w.settings).toEqual([]);
  });

  it('COM-09 / OQ-453: enabling quiet hours on a property with an invalid timezone is 422 PROPERTY_TIMEZONE_INVALID; switching them off is allowed', async () => {
    w.facts[0] = { ...w.facts[0]!, timezone: 'Mars/Olympus' };
    const on = await svc().put(
      ta,
      PROPERTY,
      { version: 0, enabledChannels: ['in_app', 'email'], quietHours: night },
      meta,
    );
    expect(!on.ok && on.error.code).toBe('PROPERTY_TIMEZONE_INVALID');
    const off = await svc().put(
      ta,
      PROPERTY,
      { version: 0, enabledChannels: ['in_app', 'email'], quietHours: { ...night, enabled: false } },
      meta,
    );
    expect(off.ok).toBe(true);
  });

  it('COM-09: a stale version is 409 VERSION_CONFLICT and changes nothing', async () => {
    await svc().put(ta, PROPERTY, { version: 0, enabledChannels: ['in_app', 'email'], quietHours: night }, meta);
    const r = await svc().put(
      ta,
      PROPERTY,
      { version: 0, enabledChannels: ['in_app', 'email'], quietHours: { ...night, enabled: false } },
      meta,
    );
    expect(!r.ok && r.error.code).toBe('VERSION_CONFLICT');
    const g = await svc().get(ta, PROPERTY, meta);
    expect(g.ok && g.value.quietHours).toEqual(night);
  });

  it('COM-09 / BR-ACC-01: the accountant is 403 FORBIDDEN, another property is 404 (logged), the module off is 403 MODULE_DISABLED, before the flag is read', async () => {
    flag = false;
    const body = { version: 0, enabledChannels: ['in_app', 'email'], quietHours: night };
    const a = await svc().put(actor('ACCOUNTANT'), PROPERTY, body, meta);
    expect(!a.ok && a.error.code).toBe('FORBIDDEN');
    const n = await svc().put(ta, ID(99), body, meta);
    expect(!n.ok && n.error.code).toBe('NOT_FOUND');
    expect(w.denials).toHaveLength(1);
    w.moduleOn = false;
    const m = await svc().put(ta, PROPERTY, body, meta);
    expect(!m.ok && m.error.code).toBe('MODULE_DISABLED');
  });

  it('R54 / OQ-452: at 23:30 IST a PUT that extends the window to 08:00 moves the held messages to 08:00 IST in one move and schedules each', async () => {
    const at = new Date('2026-12-14T18:00:00.000Z');
    const d = { ...quietDeps(), clock: { now: () => at } };
    await new ChannelSettingsService(d).put(
      ta,
      PROPERTY,
      { version: 0, enabledChannels: ['in_app', 'email'], quietHours: night },
      meta,
    );
    heldRows = [
      { id: ID(9301), propertyId: PROPERTY, channel: 'email', notBefore: new Date('2026-12-15T01:30:00.000Z') },
      { id: ID(9302), propertyId: PROPERTY, channel: 'whatsapp', notBefore: new Date('2026-12-15T01:30:00.000Z') },
    ];
    untils = [];
    w.outbox = [];
    const r = await new ChannelSettingsService(d).put(
      ta,
      PROPERTY,
      { version: 1, enabledChannels: ['in_app', 'email'], quietHours: { ...night, end: '08:00' } },
      meta,
    );
    expect(r.ok).toBe(true);
    const end = new Date('2026-12-15T02:30:00.000Z');
    expect(untils).toEqual([end]);
    expect(w.outbox.filter((e) => e.type === CommunicationsEvents.MessageRescheduled)).toEqual(
      heldRows.map((h) => ({
        type: CommunicationsEvents.MessageRescheduled,
        tenantId: TENANT,
        propertyId: PROPERTY,
        aggregateId: h.id,
        payload: { messageId: h.id, channel: h.channel, notBefore: end.toISOString() },
      })),
    );
  });

  it('R54 / OQ-452: switching quiet hours off, or a window that no longer covers now, releases the holds now (until null)', async () => {
    const at = new Date('2026-12-14T18:00:00.000Z'); // 23:30 IST
    const d = { ...quietDeps(), clock: { now: () => at } };
    const s1 = new ChannelSettingsService(d);
    await s1.put(ta, PROPERTY, { version: 0, enabledChannels: ['in_app', 'email'], quietHours: night }, meta);
    await s1.put(
      ta,
      PROPERTY,
      { version: 1, enabledChannels: ['in_app', 'email'], quietHours: { ...night, start: '23:45' } },
      meta,
    );
    await s1.put(
      ta,
      PROPERTY,
      { version: 2, enabledChannels: ['in_app', 'email'], quietHours: { ...night, enabled: false } },
      meta,
    );
    expect(untils).toEqual([new Date('2026-12-15T01:30:00.000Z'), null, null]);
  });
});

// ---- I7 slice 8 fix pass (R56.3): the contract-tester proposals ----

describe('CT COM-09 / OQ-452 every change of the window releases the property holds (each field on its own)', () => {
  let releases: QuietHoldRelease[] = [];
  function ctDeps(): CommunicationsSettingsDeps {
    const base = deps();
    return {
      ...base,
      quietHoursFlag: { isOn: async () => true },
      uow: {
        run: <T>(scope: CommunicationsScope, fn: (tx: CommunicationsSettingsTx) => Promise<T>) =>
          base.uow.run(scope, (tx) => {
            const rowOf = (id: string) => w.settings.find((x) => x.tenantId === scope.tenantId && x.row.id === id);
            return fn({
              ...tx,
              channelSettings: {
                get: (o) => tx.channelSettings.get(o),
                insert: async (id, channels, quietHours) => {
                  const saved = await tx.channelSettings.insert(id, channels);
                  const s = saved && rowOf(saved.id);
                  if (s && quietHours) s.row = { ...s.row, quietHours };
                  return s ? { ...s.row } : saved;
                },
                update: async (id, channels, expected, quietHours) => {
                  const saved = await tx.channelSettings.update(id, channels, expected);
                  const s = saved && rowOf(saved.id);
                  if (s && quietHours) s.row = { ...s.row, quietHours };
                  return s ? { ...s.row } : saved;
                },
              },
              // R54 adaptation: the PUT moves the holds (move); release stays the count-only form it no longer calls.
              quietHolds: {
                hold: async () => true,
                release: async (_now, which) => (releases.push(which), 0),
                move: async (_now, which) => (releases.push(which), []),
              },
            });
          }),
      },
    };
  }

  it('COM-09 / OQ-452: changing only the start, only the end, or only enabled each releases the property holds once', async () => {
    releases = [];
    const s = new ChannelSettingsService(ctDeps());
    const ta = actor('TENANT_ADMIN');
    const steps = [
      { enabled: true, start: '22:00', end: '07:00' },
      { enabled: true, start: '21:00', end: '07:00' },
      { enabled: true, start: '21:00', end: '06:00' },
      { enabled: false, start: '21:00', end: '06:00' },
    ];
    for (const [i, quietHours] of steps.entries()) {
      const r = await s.put(ta, PROPERTY, { version: i, enabledChannels: ['in_app', 'email'], quietHours }, meta);
      expect(r.ok, JSON.stringify(quietHours)).toBe(true);
      expect(releases, JSON.stringify(quietHours)).toEqual(
        Array.from({ length: i + 1 }, () => ({ kind: 'property', propertyId: PROPERTY })),
      );
    }
  });
});

describe('CT COM-09 / Q-12 with the flag off the audit is exactly as before', () => {
  it('COM-09 / Q-12: flag off: a channels-only PUT audits before and after without any quiet-hours field', async () => {
    const s = new ChannelSettingsService({ ...deps(), quietHoursFlag: { isOn: async () => false } });
    const r = await s.put(actor('TENANT_ADMIN'), PROPERTY, { version: 0, enabledChannels: ['in_app', 'email'] }, meta);
    expect(r.ok).toBe(true);
    expect(w.audit.at(-1)).toMatchObject({
      before: { enabledChannels: ['in_app', 'email'] },
      after: { enabledChannels: ['in_app', 'email'] },
    });
    expect(Object.keys(w.audit.at(-1)!.before as object)).toEqual(['enabledChannels']);
    expect(Object.keys(w.audit.at(-1)!.after as object)).toEqual(['enabledChannels']);
  });
});

// I7 slice 9 fix pass (owner ruling R64 M2.3, finding F1): the consent port contract, the same cases the store adapter runs in
// packages/infrastructure/communications/test/consent-port-contract.int.test.ts, against this suite's in-memory fake.
describe('R64 M2.3 / F1 / OQ-330 the ChannelConsentRepository contract on the application fake', () => {
  let seq = 0;
  const idOf = (name: string) =>
    `0193a1c2-7b4e-7c1d-9f00-${String(++seq).padStart(8, '0')}${name.length.toString().padStart(4, '0')}`;
  for (const c of CONSENT_PORT_CASES)
    it(`OQ-330: ${c.name}`, async () => {
      const refs = new Map(Object.entries(c.recipients).map(([n, kind]) => [n, { kind, id: idOf(n) }] as const));
      const out = await deps().uow.run({ tenantId: TENANT, propertyId: PROPERTY, userId: null }, async (tx) => {
        let at = 0;
        for (const [n, action] of c.actions) {
          const recipient = refs.get(n)!;
          await tx.consent.append({
            id: idOf(`a${at}`),
            recipient,
            propertyId: recipient.kind === 'member' ? PROPERTY : null,
            channel: 'whatsapp',
            action,
            at: new Date(Date.UTC(2026, 11, 10, 0, 0, at++)),
            source: 'me_preferences',
          });
        }
        return tx.consent.consented(
          c.ask.map((n) => refs.get(n)!),
          'whatsapp',
        );
      });
      expect([...out].sort()).toEqual(c.consented.map((n) => refs.get(n)!.id).sort());
    });
});
