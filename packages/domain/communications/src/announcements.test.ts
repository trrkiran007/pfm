import { describe, expect, it } from 'vitest';
import {
  ANNOUNCEMENT_ATTACHMENT_MAX_BYTES,
  ANNOUNCEMENT_ATTACHMENTS_MAX,
  ANNOUNCEMENT_BODY_MAX,
  ANNOUNCEMENT_FILE_NAME_MAX,
  ANNOUNCEMENT_SCHEDULE_MAX_DAYS,
  ANNOUNCEMENT_TEMPLATE_KEY,
  ANNOUNCEMENT_TITLE_MAX,
  AnnouncementAttachmentTypes,
  AnnouncementStatuses,
  AUDIENCE_MAX_MEMBERS,
  AUDIENCE_MAX_STRUCTURE_NODES,
  AUDIENCE_MAX_UNIT_TYPES,
  AudienceKinds,
  AudienceOccupancyTypes,
  DEFAULTERS_MIN_DAYS_DEFAULT,
  DEFAULTERS_MIN_DAYS_MAX,
  announcementDeliveryKey,
  announcementMachine,
  announcementQuotaDecision,
  announcementSourceKey,
  checkStoredAttachment,
  countAudienceChannels,
  isAnnouncementDue,
  isAnnouncementSourceKey,
  noticeLinks,
  noticeMergeValues,
  parseAnnouncementSourceKey,
  parseAudienceSpec,
  sniffAttachmentType,
  validateAnnouncementChannels,
  validateAnnouncementContent,
  validateAttachmentRequest,
  validateScheduledAt,
  catalogueEntry,
  type AnnouncementStatus,
  type ChannelDecision,
} from './index';

/**
 * I7 slice 7 (COM-04, BR-COM-02, BR-COM-05, OQ-326, OQ-327, OQ-335, OQ-336; I7.md "Announcements (COM-04)"): the pure rules of
 * announcements. The machine (CLAUDE.md section 12, OQ-335), the audience spec (exactly one kind), the content limits, the
 * attachment rules (at most 3 files of 5 MB, PDF, PNG or JPEG checked by their magic bytes), the schedule bound, the BR-COM-02
 * key (announcement, member, channel) and the plan-limit refusal at 100% (OQ-336). No clock, randomness or I/O.
 */
const A = '0193a1c2-7b4e-7c1d-9f00-0000000000a1';
const M1 = '0193a1c2-7b4e-7c1d-9f00-0000000000b1';
const M2 = '0193a1c2-7b4e-7c1d-9f00-0000000000b2';
const N1 = '0193a1c2-7b4e-7c1d-9f00-0000000000c1';
const T1 = '0193a1c2-7b4e-7c1d-9f00-0000000000d1';

const ALL: readonly AnnouncementStatus[] = ['draft', 'scheduled', 'sending', 'sent', 'cancelled'];
const LEGAL: ReadonlyArray<readonly [AnnouncementStatus, AnnouncementStatus]> = [
  ['draft', 'scheduled'],
  ['draft', 'sending'],
  ['draft', 'cancelled'],
  ['scheduled', 'sending'],
  ['scheduled', 'cancelled'],
  ['sending', 'sent'],
];
const isLegal = (from: AnnouncementStatus, to: AnnouncementStatus) => LEGAL.some(([f, t]) => f === from && t === to);

describe('OQ-335 / COM-04 the announcement machine (CLAUDE.md section 12)', () => {
  it('OQ-335: the states are draft, scheduled, sending, sent and cancelled', () => {
    expect([...AnnouncementStatuses]).toEqual(ALL);
  });

  it.each(LEGAL)('OQ-335: %s -> %s is legal', (from, to) => {
    expect(announcementMachine.canTransition(from, to)).toBe(true);
    expect(announcementMachine.transition(from, to)).toEqual({ ok: true, value: to });
  });

  const illegal = ALL.flatMap((from) => ALL.filter((to) => !isLegal(from, to)).map((to) => [from, to] as const));
  it.each(illegal)('OQ-335: %s -> %s is INVALID_STATE', (from, to) => {
    expect(announcementMachine.canTransition(from, to)).toBe(false);
    const r = announcementMachine.transition(from, to);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
  });

  it('OQ-335: sent and cancelled are terminal; a sending announcement cannot be cancelled', () => {
    expect(announcementMachine.isTerminal('sent')).toBe(true);
    expect(announcementMachine.isTerminal('cancelled')).toBe(true);
    expect(announcementMachine.canTransition('sending', 'cancelled')).toBe(false);
  });

  it('COM-04: a state outside the machine (an Object.prototype name) moves nowhere', () => {
    expect(announcementMachine.canTransition('constructor' as AnnouncementStatus, 'sent')).toBe(false);
  });
});

describe('COM-04 / OQ-327 the audience spec (exactly one kind)', () => {
  it('COM-04: the kinds are whole property, structure nodes, unit types, occupancy types, defaulters and a member list', () => {
    expect([...AudienceKinds]).toEqual([
      'property',
      'structure_nodes',
      'unit_types',
      'occupancy_types',
      'defaulters',
      'members',
    ]);
    expect([...AudienceOccupancyTypes]).toEqual(['owner', 'tenant_occupant', 'family', 'lessee']);
  });

  it('COM-04: the whole property needs nothing else', () => {
    expect(parseAudienceSpec({ kind: 'property' })).toEqual({ ok: true, value: { kind: 'property' } });
  });

  it('COM-04: structure node ids (descendants are resolved later), de-duplicated and sorted', () => {
    expect(parseAudienceSpec({ kind: 'structure_nodes', structureNodeIds: [N1, N1] })).toEqual({
      ok: true,
      value: { kind: 'structure_nodes', structureNodeIds: [N1] },
    });
  });

  it('COM-04: unit type ids and occupancy types', () => {
    expect(parseAudienceSpec({ kind: 'unit_types', unitTypeIds: [T1] }).ok).toBe(true);
    expect(parseAudienceSpec({ kind: 'occupancy_types', occupancyTypes: ['tenant_occupant', 'owner'] })).toEqual({
      ok: true,
      value: { kind: 'occupancy_types', occupancyTypes: ['owner', 'tenant_occupant'] },
    });
  });

  it('OQ-327: defaulters default to at least 1 day overdue; the minimum is whole and bounded', () => {
    expect(DEFAULTERS_MIN_DAYS_DEFAULT).toBe(1);
    expect(parseAudienceSpec({ kind: 'defaulters' })).toEqual({
      ok: true,
      value: { kind: 'defaulters', minDaysOverdue: 1 },
    });
    expect(parseAudienceSpec({ kind: 'defaulters', minDaysOverdue: 30 })).toEqual({
      ok: true,
      value: { kind: 'defaulters', minDaysOverdue: 30 },
    });
    for (const bad of [0, -1, 1.5, DEFAULTERS_MIN_DAYS_MAX + 1, '3'])
      expect(parseAudienceSpec({ kind: 'defaulters', minDaysOverdue: bad }).ok, String(bad)).toBe(false);
  });

  it('COM-04: a member id list', () => {
    expect(parseAudienceSpec({ kind: 'members', memberIds: [M2, M1] })).toEqual({
      ok: true,
      value: { kind: 'members', memberIds: [M1, M2] },
    });
  });

  it('COM-04: ids are UUIDs; lists are not empty and bounded', () => {
    expect(AUDIENCE_MAX_STRUCTURE_NODES).toBe(100);
    expect(AUDIENCE_MAX_UNIT_TYPES).toBe(50);
    expect(AUDIENCE_MAX_MEMBERS).toBe(1000);
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => `0193a1c2-7b4e-7c1d-9f00-${String(i).padStart(12, '0')}`);
    for (const bad of [
      { kind: 'structure_nodes', structureNodeIds: [] },
      { kind: 'structure_nodes', structureNodeIds: ['not-a-uuid'] },
      { kind: 'structure_nodes', structureNodeIds: many(AUDIENCE_MAX_STRUCTURE_NODES + 1) },
      { kind: 'unit_types', unitTypeIds: [] },
      { kind: 'unit_types', unitTypeIds: many(AUDIENCE_MAX_UNIT_TYPES + 1) },
      { kind: 'occupancy_types', occupancyTypes: [] },
      { kind: 'occupancy_types', occupancyTypes: ['landlord'] },
      { kind: 'members', memberIds: [] },
      { kind: 'members', memberIds: [42] },
      { kind: 'members', memberIds: many(AUDIENCE_MAX_MEMBERS + 1) },
    ]) {
      const r = parseAudienceSpec(bad);
      expect(r.ok, JSON.stringify(bad).slice(0, 80)).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
    }
    expect(parseAudienceSpec({ kind: 'members', memberIds: many(AUDIENCE_MAX_MEMBERS) }).ok).toBe(true);
  });

  it('COM-04: exactly one kind: an unknown kind, a missing one, or keys of another kind are refused', () => {
    for (const bad of [
      null,
      'property',
      {},
      { kind: 'tower' },
      { kind: 'property', memberIds: [M1] },
      { kind: 'members', memberIds: [M1], unitTypeIds: [T1] },
      { kind: 'defaulters', minDaysOverdue: 1, structureNodeIds: [N1] },
    ]) {
      const r = parseAudienceSpec(bad);
      expect(r.ok, JSON.stringify(bad)).toBe(false);
      if (!r.ok) expect(r.error.details?.[0]).toMatchObject({ field: expect.stringMatching(/^audience/) });
    }
  });
});

describe('COM-04 the content, the channels and the schedule', () => {
  it('COM-04: title and body are trimmed, required and bounded', () => {
    expect(ANNOUNCEMENT_TITLE_MAX).toBe(150);
    expect(ANNOUNCEMENT_BODY_MAX).toBe(5000);
    expect(validateAnnouncementContent({ title: '  Water supply  ', body: ' Line one\nLine two ' })).toEqual({
      ok: true,
      value: { title: 'Water supply', body: 'Line one\nLine two' },
    });
    for (const bad of [
      { title: '', body: 'x' },
      { title: '   ', body: 'x' },
      { title: 'x', body: '' },
      { title: 'x'.repeat(ANNOUNCEMENT_TITLE_MAX + 1), body: 'x' },
      { title: 'x', body: 'x'.repeat(ANNOUNCEMENT_BODY_MAX + 1) },
      { title: 'two\nlines', body: 'x' },
      { title: 'bell\u0007', body: 'x' },
      { title: 'x', body: 'nul\u0000' },
    ]) {
      const r = validateAnnouncementContent(bad);
      expect(r.ok, JSON.stringify(bad).slice(0, 60)).toBe(false);
    }
    expect(validateAnnouncementContent({ title: 'x'.repeat(ANNOUNCEMENT_TITLE_MAX), body: 'y' }).ok).toBe(true);
  });

  it('COM-04: channels are a non-empty set of in_app, email and whatsapp, in canonical order', () => {
    expect(validateAnnouncementChannels(['whatsapp', 'in_app', 'email', 'email'])).toEqual({
      ok: true,
      value: ['in_app', 'email', 'whatsapp'],
    });
    for (const bad of [[], ['sms'], ['push'], ['fax']]) expect(validateAnnouncementChannels(bad).ok).toBe(false);
  });

  it('COM-04: a scheduled time is in the future and at most the bound ahead', () => {
    const now = new Date('2026-12-14T04:30:00.000Z');
    expect(ANNOUNCEMENT_SCHEDULE_MAX_DAYS).toBe(90);
    const later = new Date(now.getTime() + 60_000);
    expect(validateScheduledAt(later, now)).toEqual({ ok: true, value: later });
    const edge = new Date(now.getTime() + ANNOUNCEMENT_SCHEDULE_MAX_DAYS * 86_400_000);
    expect(validateScheduledAt(edge, now).ok).toBe(true);
    for (const bad of [now, new Date(now.getTime() - 1), new Date(edge.getTime() + 1), new Date(Number.NaN)]) {
      const r = validateScheduledAt(bad, now);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.details?.[0]).toMatchObject({ field: 'scheduledAt' });
    }
  });

  it('COM-04: a scheduled announcement is due at or after its time (a past-due one is caught up)', () => {
    const at = new Date('2026-12-14T04:30:00.000Z');
    expect(isAnnouncementDue(at, new Date(at.getTime() - 1))).toBe(false);
    expect(isAnnouncementDue(at, at)).toBe(true);
    expect(isAnnouncementDue(at, new Date(at.getTime() + 3 * 86_400_000))).toBe(true);
  });
});

describe('COM-04 / OQ-326 attachments', () => {
  const PDF = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
  const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
  const EXE = Uint8Array.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);

  it('OQ-326: at most 3 files of at most 5 MB, PDF, PNG or JPEG', () => {
    expect(ANNOUNCEMENT_ATTACHMENTS_MAX).toBe(3);
    expect(ANNOUNCEMENT_ATTACHMENT_MAX_BYTES).toBe(5 * 1024 * 1024);
    expect([...AnnouncementAttachmentTypes]).toEqual(['application/pdf', 'image/png', 'image/jpeg']);
  });

  it('OQ-326: the type is decided by the magic bytes', () => {
    expect(sniffAttachmentType(PDF)).toBe('application/pdf');
    expect(sniffAttachmentType(PNG)).toBe('image/png');
    expect(sniffAttachmentType(JPEG)).toBe('image/jpeg');
    expect(sniffAttachmentType(EXE)).toBeNull();
    expect(sniffAttachmentType(new Uint8Array())).toBeNull();
    expect(sniffAttachmentType(PNG.slice(0, 4))).toBeNull();
  });

  it('OQ-326: an upload request names an allowed type, a size within the limit, a plain file name, and a free slot', () => {
    const good = { contentType: 'application/pdf', sizeBytes: 1024, fileName: 'notice.pdf', confirmedCount: 0 };
    expect(validateAttachmentRequest(good)).toEqual({
      ok: true,
      value: { contentType: 'application/pdf', sizeBytes: 1024, fileName: 'notice.pdf' },
    });
    expect(validateAttachmentRequest({ ...good, sizeBytes: ANNOUNCEMENT_ATTACHMENT_MAX_BYTES }).ok).toBe(true);
    expect(validateAttachmentRequest({ ...good, confirmedCount: 2 }).ok).toBe(true);
    for (const bad of [
      { ...good, contentType: 'text/html' },
      { ...good, sizeBytes: 0 },
      { ...good, sizeBytes: ANNOUNCEMENT_ATTACHMENT_MAX_BYTES + 1 },
      { ...good, sizeBytes: 1.5 },
      { ...good, fileName: '' },
      { ...good, fileName: '../etc/passwd' },
      { ...good, fileName: 'a\\b.pdf' },
      { ...good, fileName: 'x'.repeat(ANNOUNCEMENT_FILE_NAME_MAX + 1) },
      { ...good, fileName: 'line\nbreak.pdf' },
    ]) {
      const r = validateAttachmentRequest(bad);
      expect(r.ok, JSON.stringify(bad).slice(0, 80)).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
    }
    const full = validateAttachmentRequest({ ...good, confirmedCount: ANNOUNCEMENT_ATTACHMENTS_MAX });
    expect(full.ok).toBe(false);
    if (!full.ok) expect(full.error.details?.[0]).toMatchObject({ field: 'attachments' });
  });

  it('OQ-326: the confirm step checks the stored object: present, declared type, size and magic bytes', () => {
    const declared = { contentType: 'image/png' as const, sizeBytes: 2048 };
    expect(checkStoredAttachment(declared, { contentType: 'image/png', sizeBytes: 2048 }, PNG)).toEqual({
      kind: 'ok',
    });
    expect(checkStoredAttachment(declared, null, null)).toEqual({ kind: 'missing' });
    for (const [stored, prefix] of [
      [{ contentType: 'image/jpeg', sizeBytes: 2048 }, PNG],
      [{ contentType: 'image/png', sizeBytes: ANNOUNCEMENT_ATTACHMENT_MAX_BYTES + 1 }, PNG],
      [{ contentType: 'image/png', sizeBytes: 0 }, PNG],
      [{ contentType: 'image/png', sizeBytes: 2048 }, PDF],
      [{ contentType: 'image/png', sizeBytes: 2048 }, EXE],
      [{ contentType: 'image/png', sizeBytes: 2048 }, null],
    ] as const) {
      const r = checkStoredAttachment(declared, stored, prefix);
      expect(r.kind, JSON.stringify(stored)).toBe('invalid');
    }
  });
});

describe('BR-COM-02 / COM-04 the delivery key, the deep link and the plan limit', () => {
  it('BR-COM-02: the key is (announcement, member, channel): the source key names the announcement by its UUID only', () => {
    expect(announcementSourceKey(A)).toBe(`announcement:${A}`);
    expect(isAnnouncementSourceKey(`announcement:${A}`)).toBe(true);
    expect(isAnnouncementSourceKey(`announcement:${A}:x`)).toBe(false);
    expect(parseAnnouncementSourceKey(`announcement:${A}`)).toBe(A);
    expect(parseAnnouncementSourceKey('dues-reminder:x')).toBeNull();
    expect(announcementDeliveryKey(A, M1, 'email')).toEqual({
      sourceEventId: `announcement:${A}`,
      recipientKey: `member:${M1}`,
      channel: 'email',
    });
    expect(announcementDeliveryKey(A, M1, 'email')).not.toEqual(announcementDeliveryKey(A, M1, 'whatsapp'));
  });

  it('OQ-326: email and WhatsApp carry a deep link by announcement UUID, never a file', () => {
    expect(ANNOUNCEMENT_TEMPLATE_KEY).toBe('communications.announcement');
    expect(catalogueEntry(ANNOUNCEMENT_TEMPLATE_KEY)?.notificationType).toBe('announcement');
    expect(noticeLinks('https://app.example.test/', { announcementId: A })).toEqual({
      'announcement.link': `https://app.example.test/me/announcements/${A}`,
    });
    const values = noticeMergeValues(
      { announcementId: A },
      {
        webBaseUrl: 'https://app.example.test',
        recipientName: 'Synthetic Resident',
        property: { name: 'Green Meadows', terminology: {} },
        tenantName: null,
        unitCode: null,
        invoice: null,
        receipt: null,
        payment: null,
        booking: null,
        announcementTitle: 'Water supply on Sunday',
      },
      ANNOUNCEMENT_TEMPLATE_KEY,
    );
    expect(values['announcement.title']).toBe('Water supply on Sunday');
    expect(values['announcement.link']).toBe(`https://app.example.test/me/announcements/${A}`);
  });

  it('OQ-336: at or above 100% of the monthly plan volume an announcement is refused 422 PLAN_LIMIT_REACHED', () => {
    expect(announcementQuotaDecision(99, 100)).toEqual({ ok: true, value: undefined });
    expect(announcementQuotaDecision(0, null)).toEqual({ ok: true, value: undefined });
    for (const [total, limit] of [
      [100, 100],
      [150, 100],
      [0, 0],
    ] as const) {
      const r = announcementQuotaDecision(total, limit);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('PLAN_LIMIT_REACHED');
    }
  });
});

describe('BR-COM-05 / COM-04 the audience preview counts', () => {
  const allowed = (channel: 'in_app' | 'email' | 'whatsapp'): ChannelDecision => ({ channel, outcome: 'allowed' });
  const skipped = (channel: 'in_app' | 'email' | 'whatsapp', reason: string): ChannelDecision =>
    ({ channel, outcome: 'skipped', reason }) as ChannelDecision;
  it('BR-COM-05: counts per channel only, after opt-outs and consent; held counts (sent later)', () => {
    const counts = countAudienceChannels([
      [allowed('in_app'), allowed('email'), skipped('whatsapp', 'no_consent')],
      [allowed('in_app'), skipped('email', 'opted_out'), allowed('whatsapp')],
      [
        allowed('in_app'),
        { channel: 'email', outcome: 'held', heldUntil: new Date('2026-12-14T01:30:00Z') },
        skipped('whatsapp', 'no_contact'),
      ],
    ]);
    expect(counts).toEqual({ recipients: 3, channels: { in_app: 3, email: 2, whatsapp: 1 } });
    expect(countAudienceChannels([])).toEqual({ recipients: 0, channels: { in_app: 0, email: 0, whatsapp: 0 } });
  });
});
