import { describe, expect, it } from 'vitest';
import {
  ANNOUNCEMENT_AUTO_CANCELLED_V1,
  ANNOUNCEMENT_SEND_REQUESTED_V1,
  AnnouncementAutoCancelledPayloadSchema,
  AnnouncementSendRequestedPayloadSchema,
} from '../events/communications-announcements';
import { EVENT_TYPE_RE } from '../events/envelope';
import { generateOpenApiDocument } from '../openapi-registry';
import {
  AnnouncementAttachmentSchema,
  AnnouncementAttachmentUploadBody,
  AnnouncementAttachmentUploadView,
  AnnouncementAudienceCountsSchema,
  AnnouncementListQuery,
  AnnouncementSchema,
  AnnouncementsResponse,
  CancelAnnouncementBody,
  CreateAnnouncementBody,
  MyAnnouncementListQuery,
  MyAnnouncementSchema,
  MyAnnouncementsResponse,
  SendAnnouncementBody,
  UpdateAnnouncementBody,
} from './communications';
import { codesOf, V1_ROUTES } from './routes';

/**
 * I7 slice 7 (COM-04, OQ-326, OQ-327, OQ-335, OQ-336, OQ-338; I7.md "Endpoints"): the announcement routes and the fan-out
 * trigger. Transport shapes only: the audience, content, schedule and attachment rules are the domain's and answer 400
 * VALIDATION_FAILED; the routes are appended after the slice 6 fix routes (R12). Synthetic ids only.
 */
const OPS = [
  'createAnnouncement',
  'listAnnouncements',
  'getAnnouncement',
  'updateAnnouncement',
  'previewAnnouncementAudience',
  'sendAnnouncement',
  'cancelAnnouncement',
  'requestAnnouncementAttachmentUpload',
  'confirmAnnouncementAttachment',
  'listMyAnnouncements',
  'getMyAnnouncement',
];
const OP = (id: string) => V1_ROUTES.find((r) => r.operationId === id)!;
const ID = '0196f3e4-5555-7aaa-8bbb-000000000001';
const base = '/properties/{propertyId}/announcements';
const valid = {
  title: 'Water supply interruption',
  body: 'Water supply will be interrupted on Sunday from 10:00 to 14:00.',
  audience: { kind: 'property' },
  channels: ['in_app', 'email'],
};

describe('COM-04 announcement routes', () => {
  it('R12: appended after the slice 6 fix routes (resetNotificationRule), in this order, at the end', () => {
    const at = V1_ROUTES.findIndex((r) => r.operationId === 'resetNotificationRule');
    expect(at).toBeGreaterThanOrEqual(0);
    expect(V1_ROUTES.slice(at + 1, at + 1 + OPS.length).map((r) => r.operationId)).toEqual(OPS);
  });

  it('COM-04 / BR-ACC-01: methods, paths, statuses and the documented codes', () => {
    const shape = (id: string) => {
      const r = OP(id);
      return { method: r.method, path: r.path, status: r.status ?? 200, auth: r.auth, tag: r.tag };
    };
    expect(OPS.map(shape)).toEqual([
      { method: 'post', path: base, status: 201, auth: true, tag: 'communications' },
      { method: 'get', path: base, status: 200, auth: true, tag: 'communications' },
      { method: 'get', path: `${base}/{announcementId}`, status: 200, auth: true, tag: 'communications' },
      { method: 'patch', path: `${base}/{announcementId}`, status: 200, auth: true, tag: 'communications' },
      {
        method: 'post',
        path: `${base}/{announcementId}/audience-preview`,
        status: 200,
        auth: true,
        tag: 'communications',
      },
      { method: 'post', path: `${base}/{announcementId}/send`, status: 200, auth: true, tag: 'communications' },
      { method: 'post', path: `${base}/{announcementId}/cancel`, status: 200, auth: true, tag: 'communications' },
      {
        method: 'post',
        path: `${base}/{announcementId}/attachments/upload-url`,
        status: 200,
        auth: true,
        tag: 'communications',
      },
      {
        method: 'post',
        path: `${base}/{announcementId}/attachments/{attachmentId}/confirm`,
        status: 200,
        auth: true,
        tag: 'communications',
      },
      { method: 'get', path: '/me/announcements', status: 200, auth: true, tag: 'communications' },
      { method: 'get', path: '/me/announcements/{announcementId}', status: 200, auth: true, tag: 'communications' },
    ]);
    // ADR-0007 / OQ-338: only the send takes an Idempotency-Key (it starts a fan-out that meters the plan).
    expect(OPS.filter((id) => (OP(id) as { idempotent?: boolean }).idempotent)).toEqual(['sendAnnouncement']);
    // The operation's own codes; codesOf adds the ADR-0007 key codes of an idempotent route.
    expect(codesOf(OP('sendAnnouncement'))[400]).toEqual(
      expect.arrayContaining(['VALIDATION_FAILED', 'IDEMPOTENCY_KEY_REQUIRED']),
    );
    // A15 (R50 M3): an invalid property time zone is 422 PROPERTY_TIMEZONE_INVALID at send and preview (appended, R12).
    expect(OP('sendAnnouncement').codes).toEqual({
      400: ['VALIDATION_FAILED'],
      403: ['FORBIDDEN', 'MODULE_DISABLED'],
      404: ['NOT_FOUND'],
      409: ['VERSION_CONFLICT', 'INVALID_STATE'],
      422: ['PLAN_LIMIT_REACHED', 'AUDIENCE_EMPTY', 'PROPERTY_ARCHIVED', 'PROPERTY_TIMEZONE_INVALID'],
    });
    expect(codesOf(OP('previewAnnouncementAudience'))).toMatchObject({
      422: ['AUDIENCE_EMPTY', 'PROPERTY_TIMEZONE_INVALID'],
    });
    expect(codesOf(OP('cancelAnnouncement'))).toMatchObject({ 409: ['VERSION_CONFLICT', 'INVALID_STATE'] });
    expect(codesOf(OP('getMyAnnouncement'))).toMatchObject({ 404: ['NOT_FOUND'] });
    for (const id of OPS) expect(OP(id).requirements, id).toEqual(expect.arrayContaining(['COM-04']));
  });

  it('COM-04: the create body is strict: one line title of 1..150, body 1..5000, one audience kind, 1..3 MVP channels', () => {
    const ok = (b: unknown) => CreateAnnouncementBody.safeParse(b).success;
    expect(ok(valid)).toBe(true);
    for (const audience of [
      { kind: 'structure_nodes', structureNodeIds: [ID] },
      { kind: 'unit_types', unitTypeIds: [ID] },
      { kind: 'occupancy_types', occupancyTypes: ['owner', 'lessee'] },
      { kind: 'defaulters', minDaysOverdue: 30 },
      { kind: 'defaulters' },
      { kind: 'members', memberIds: [ID] },
    ])
      expect(ok({ ...valid, audience }), JSON.stringify(audience)).toBe(true);
    for (const bad of [
      { ...valid, title: '' },
      { ...valid, title: 'x'.repeat(151) },
      { ...valid, title: 'two\nlines' },
      { ...valid, body: 'x'.repeat(5001) },
      { ...valid, audience: { kind: 'tower' } },
      { ...valid, audience: { kind: 'property', memberIds: [ID] } },
      { ...valid, audience: { kind: 'members', memberIds: [] } },
      { ...valid, audience: { kind: 'members', memberIds: ['GM-1'] } },
      { ...valid, audience: { kind: 'defaulters', minDaysOverdue: 0 } },
      { ...valid, channels: [] },
      { ...valid, channels: ['sms'] },
      { ...valid, tenantId: ID },
    ])
      expect(ok(bad), JSON.stringify(bad)).toBe(false);
  });

  it('COM-04: PATCH needs the version and at least one change; send takes the version and an optional instant; cancel the version', () => {
    expect(UpdateAnnouncementBody.safeParse({ version: 1, title: 'Lift maintenance' }).success).toBe(true);
    for (const bad of [{ title: 'x' }, { version: 1 }, { version: 0, title: 'x' }, { version: 1, status: 'sent' }])
      expect(UpdateAnnouncementBody.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    expect(SendAnnouncementBody.safeParse({ version: 1 }).success).toBe(true);
    expect(SendAnnouncementBody.safeParse({ version: 1, scheduledAt: '2026-12-20T04:30:00.000Z' }).success).toBe(true);
    expect(SendAnnouncementBody.safeParse({ version: 1, scheduledAt: null }).success).toBe(true);
    for (const bad of [{}, { version: 1, scheduledAt: '20-12-2026' }, { version: 1, channels: ['email'] }])
      expect(SendAnnouncementBody.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    expect(CancelAnnouncementBody.safeParse({ version: 2 }).success).toBe(true);
    expect(CancelAnnouncementBody.safeParse({ version: 2, reason: 'x' }).success).toBe(false);
  });

  it('OQ-326: the upload request names a PDF, PNG or JPEG of at most 5 MB; the answer is a presigned POST', () => {
    const ok = (b: unknown) => AnnouncementAttachmentUploadBody.safeParse(b).success;
    expect(ok({ fileName: 'notice.pdf', contentType: 'application/pdf', sizeBytes: 1024 })).toBe(true);
    for (const bad of [
      { fileName: 'notice.exe', contentType: 'application/x-msdownload', sizeBytes: 10 },
      { fileName: 'notice.pdf', contentType: 'application/pdf', sizeBytes: 5 * 1024 * 1024 + 1 },
      { fileName: 'notice.pdf', contentType: 'application/pdf', sizeBytes: 0 },
      { fileName: '', contentType: 'image/png', sizeBytes: 10 },
      { fileName: 'a.png', contentType: 'image/png', sizeBytes: 10, key: 'x' },
    ])
      expect(ok(bad), JSON.stringify(bad)).toBe(false);
    expect(
      AnnouncementAttachmentUploadView.safeParse(OP('requestAnnouncementAttachmentUpload').examples?.response).success,
    ).toBe(true);
  });

  it('API-08: the lists are cursor-paged (limit, cursor), staff may filter by status; offset is refused', () => {
    expect(
      AnnouncementListQuery.safeParse({ limit: '20', cursor: ID, status: 'scheduled', fields: 'id,title' }).success,
    ).toBe(true);
    expect(AnnouncementListQuery.safeParse({ status: 'overdue' }).success).toBe(false);
    expect(AnnouncementListQuery.safeParse({ offset: '10' }).success).toBe(false);
    expect(AnnouncementListQuery.safeParse({ limit: '101' }).success).toBe(false);
    expect(MyAnnouncementListQuery.safeParse({ limit: '20' }).success).toBe(true);
    expect(MyAnnouncementListQuery.safeParse({ status: 'sent' }).success).toBe(false);
  });

  it('COM-04: every example parses its schema; a recipient view never carries the audience, channels or counts', () => {
    expect(CreateAnnouncementBody.safeParse(OP('createAnnouncement').examples?.request).success).toBe(true);
    for (const id of [
      'createAnnouncement',
      'getAnnouncement',
      'updateAnnouncement',
      'sendAnnouncement',
      'cancelAnnouncement',
    ])
      expect(AnnouncementSchema.safeParse(OP(id).examples?.response).success, id).toBe(true);
    expect(AnnouncementsResponse.safeParse(OP('listAnnouncements').examples?.response).success).toBe(true);
    expect(
      AnnouncementAudienceCountsSchema.safeParse(OP('previewAnnouncementAudience').examples?.response).success,
    ).toBe(true);
    expect(AnnouncementAttachmentSchema.safeParse(OP('confirmAnnouncementAttachment').examples?.response).success).toBe(
      true,
    );
    expect(MyAnnouncementsResponse.safeParse(OP('listMyAnnouncements').examples?.response).success).toBe(true);
    const mine = OP('getMyAnnouncement').examples?.response as Record<string, unknown>;
    expect(MyAnnouncementSchema.strict().safeParse(mine).success).toBe(true);
    for (const k of ['audience', 'channels', 'recipientCount', 'status']) expect(mine).not.toHaveProperty(k);
  });

  it('COM-04: every operation is in the generated OpenAPI document', () => {
    const doc = generateOpenApiDocument('0.0.0-test') as unknown as {
      paths: Record<string, Record<string, { operationId?: string }>>;
    };
    for (const id of OPS) {
      const r = OP(id);
      expect(doc.paths[`/api/v1${r.path}`]?.[r.method]?.operationId, id).toBe(id);
    }
  });
});

describe('COM-04 / ADR-0018 communications.announcement.send-requested.v1 (the fan-out trigger)', () => {
  it('COM-04: a versioned type of communications; the payload is the announcement id only (strict)', () => {
    expect(ANNOUNCEMENT_SEND_REQUESTED_V1).toBe('communications.announcement.send-requested.v1');
    expect(EVENT_TYPE_RE.test(ANNOUNCEMENT_SEND_REQUESTED_V1)).toBe(true);
    expect(AnnouncementSendRequestedPayloadSchema.safeParse({ announcementId: ID }).success).toBe(true);
    for (const bad of [{}, { announcementId: 'GM-1' }, { announcementId: ID, title: 'x' }])
      expect(AnnouncementSendRequestedPayloadSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// Contract-test proposals (I7 slice 7, CT). Target: packages/contracts/src/v1/communications-announcements.test.ts (append).
// Request examples, the upload key shape, and strictness the suite leaves open (mutants listed in mutants.md).
// ---------------------------------------------------------------------------------------------------------------------------
describe('CT COM-04 announcement contract additions', () => {
  it('COM-04: every request example parses its body schema strictly', () => {
    expect(UpdateAnnouncementBody.safeParse(OP('updateAnnouncement').examples?.request).success).toBe(true);
    expect(SendAnnouncementBody.safeParse(OP('sendAnnouncement').examples?.request).success).toBe(true);
    expect(CancelAnnouncementBody.safeParse(OP('cancelAnnouncement').examples?.request).success).toBe(true);
    expect(
      AnnouncementAttachmentUploadBody.safeParse(OP('requestAnnouncementAttachmentUpload').examples?.request).success,
    ).toBe(true);
  });

  // Adapted (owner ruling R50 M1, OQ-422): the upload goes to the pending key; the confirm copies it to `announcements/...`.
  it('OQ-326 / ADR-0008: the upload example key is four UUIDs under announcements-pending/, the attachment id last, never a number', () => {
    const r = OP('requestAnnouncementAttachmentUpload').examples?.response as {
      attachmentId: string;
      key: string;
      fields: Record<string, string>;
    };
    const U = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
    expect(r.key).toMatch(new RegExp(`^announcements-pending/${U}/${U}/${U}/${U}$`));
    expect(r.key.endsWith(`/${r.attachmentId}`)).toBe(true);
    expect(r.fields.key).toBe(r.key);
  });

  it('COM-04: the audience is strict for every kind, and the bounds are the domain bounds', () => {
    const ok = (audience: unknown) => CreateAnnouncementBody.safeParse({ ...valid, audience }).success;
    expect(ok({ kind: 'property', extra: 1 })).toBe(false);
    expect(ok({ kind: 'defaulters', minDaysOverdue: 365 })).toBe(true);
    expect(ok({ kind: 'defaulters', minDaysOverdue: 366 })).toBe(false);
    const ids = (n: number) =>
      Array.from({ length: n }, (_, i) => `0196f3e4-5555-7aaa-8bbb-${String(i).padStart(12, '0')}`);
    expect(ok({ kind: 'members', memberIds: ids(1000) })).toBe(true);
    expect(ok({ kind: 'members', memberIds: ids(1001) })).toBe(false);
    expect(ok({ kind: 'structure_nodes', structureNodeIds: ids(101) })).toBe(false);
    expect(ok({ kind: 'unit_types', unitTypeIds: ids(51) })).toBe(false);
    expect(ok({ kind: 'occupancy_types', occupancyTypes: [] })).toBe(false);
    expect(CreateAnnouncementBody.safeParse({ ...valid, title: 'line\rbreak' }).success).toBe(false);
  });

  it('API-08: the list queries are strict (an unknown parameter is refused)', () => {
    expect(AnnouncementListQuery.safeParse({ page: '2' }).success).toBe(false);
    expect(MyAnnouncementListQuery.safeParse({ offset: '10' }).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// I7 slice 7 fix pass (owner rulings R47, R49, R50; 2026-12-14): the contract changes.
// ---------------------------------------------------------------------------------------------------------------------------
describe('R47 / R49 / R50 announcement contract changes', () => {
  it('R47 / OQ-434: an announcement shows why the system cancelled it (one of three reasons, else null)', () => {
    const ex = OP('getAnnouncement').examples?.response as Record<string, unknown>;
    expect(ex.cancelReason).toBeNull();
    for (const cancelReason of ['plan_limit_reached', 'audience_empty', 'too_late', null])
      expect(AnnouncementSchema.safeParse({ ...ex, cancelReason }).success, String(cancelReason)).toBe(true);
    expect(AnnouncementSchema.safeParse({ ...ex, cancelReason: 'cancelled_by_user' }).success).toBe(false);
    const { cancelReason: _omitted, ...without } = ex;
    expect(AnnouncementSchema.safeParse(without).success).toBe(false);
  });

  it('R49 / OQ-437: PATCH may move a scheduled announcement (a future instant, never null) and that alone is a change', () => {
    expect(UpdateAnnouncementBody.safeParse({ version: 2, scheduledAt: '2026-12-21T04:30:00.000Z' }).success).toBe(
      true,
    );
    for (const bad of [
      { version: 2, scheduledAt: null },
      { version: 2, scheduledAt: '21-12-2026' },
    ])
      expect(UpdateAnnouncementBody.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    expect(OP('updateAnnouncement').codes).toEqual({
      400: ['VALIDATION_FAILED'],
      403: ['FORBIDDEN', 'MODULE_DISABLED'],
      404: ['NOT_FOUND'],
      409: ['VERSION_CONFLICT', 'INVALID_STATE'],
      422: ['PROPERTY_ARCHIVED', 'PLAN_LIMIT_REACHED', 'AUDIENCE_EMPTY', 'PROPERTY_TIMEZONE_INVALID'],
    });
    expect(OP('updateAnnouncement').description).toMatch(/scheduled/);
    expect(OP('updateAnnouncement').requirements).toEqual(expect.arrayContaining(['OQ-437', 'OQ-423']));
  });

  it('R49 / R50: the send documents send-now on a scheduled announcement, the 5-minute tick and the 24-hour catch-up', () => {
    const d = OP('sendAnnouncement').description ?? '';
    expect(d).toMatch(/up to 5 minutes/);
    expect(d).toMatch(/24 hours/);
    expect(d).toMatch(/scheduled announcement/);
    expect(OP('sendAnnouncement').requirements).toEqual(expect.arrayContaining(['OQ-432', 'OQ-435']));
  });

  it('R50 M1 / OQ-422: the upload documents the pending key, the copy on confirm, the cap of 3 waiting and the 24-hour expiry', () => {
    const d = OP('requestAnnouncementAttachmentUpload').description ?? '';
    expect(d).toMatch(/announcements-pending\//);
    expect(d).toMatch(/at most 3/);
    expect(d).toMatch(/24 hours/);
    expect(OP('confirmAnnouncementAttachment').description).toMatch(/cop(y|ies)/);
    expect(OP('requestAnnouncementAttachmentUpload').requirements).toEqual(expect.arrayContaining(['OQ-422']));
  });
});

describe('R47 / ADR-0018 communications.announcement.auto-cancelled.v1 (the author is told)', () => {
  it('R47: a versioned type; the payload is the announcement id, the reason and the author id (or null), strict', () => {
    expect(ANNOUNCEMENT_AUTO_CANCELLED_V1).toBe('communications.announcement.auto-cancelled.v1');
    expect(EVENT_TYPE_RE.test(ANNOUNCEMENT_AUTO_CANCELLED_V1)).toBe(true);
    const ok = { announcementId: ID, cancelReason: 'too_late', authorUserId: ID };
    expect(AnnouncementAutoCancelledPayloadSchema.safeParse(ok).success).toBe(true);
    expect(AnnouncementAutoCancelledPayloadSchema.safeParse({ ...ok, authorUserId: null }).success).toBe(true);
    for (const bad of [
      { ...ok, cancelReason: 'cancelled' },
      { announcementId: ID, cancelReason: 'too_late' },
      { ...ok, title: 'x' },
      { ...ok, announcementId: 'GM-1' },
    ])
      expect(AnnouncementAutoCancelledPayloadSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
});
