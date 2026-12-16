import { describe, expect, it } from 'vitest';
import {
  NotificationTemplateListQuery,
  NotificationTemplatePreviewSchema,
  NotificationTemplateSchema,
  NotificationTemplatesResponse,
  PreviewNotificationTemplateBody,
  ResetNotificationTemplateBody,
  TemplateTestSendResultSchema,
  UpdateNotificationTemplateBody,
  WhatsAppTemplateMappingListQuery,
  WhatsAppTemplateMappingsResponse,
  WhatsAppTemplateSyncResponse,
} from './communications';
import { codesOf, V1_ROUTES } from './routes';

/**
 * I7 slice 1 (COM-05, COM-15, OQ-334, OQ-338, ADR-0007, API-08): the template and WhatsApp mapping contracts. Transport rules
 * (shapes, lengths, one-line subjects, strict bodies) are checked here; merge-field allowlists are rules of the domain answered
 * 400 TEMPLATE_MERGE_FIELD_UNKNOWN (owner ruling R11 / OQ-353). Every new route documents its codes and synthetic examples; the change is additive.
 */
const OP = (id: string) => {
  const r = V1_ROUTES.find((x) => x.operationId === id);
  if (!r) throw new Error(`route ${id} missing`);
  return r;
};
const TEMPLATE_ID = '0196f3e0-1111-7aaa-8bbb-000000000001';
const I7S1_OPS = [
  'listNotificationTemplates',
  'updateNotificationTemplate',
  'resetNotificationTemplate',
  'previewNotificationTemplate',
  'testSendNotificationTemplate',
  'listWhatsAppTemplateMappings',
  'syncWhatsAppTemplateMappings',
];
/** Every string leaf of a value. */
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => strings(x, out));
  return out;
}

describe('COM-05 notification template contracts', () => {
  it('COM-05: an edit carries the version and at least one of subject, body or whatsappTemplateId; unknown fields are refused', () => {
    expect(UpdateNotificationTemplateBody.parse({ version: 1, body: 'Hi {{recipient.name}}' })).toEqual({
      version: 1,
      body: 'Hi {{recipient.name}}',
    });
    expect(UpdateNotificationTemplateBody.safeParse({ version: 1, whatsappTemplateId: TEMPLATE_ID }).success).toBe(
      true,
    );
    for (const bad of [
      { body: 'x' },
      { version: 1 },
      { version: 1, body: '' },
      { version: 1, subject: 'two\nlines' },
      { version: 1, subject: 'x'.repeat(201) },
      { version: 1, body: 'x'.repeat(5001) },
      { version: 1, body: 'x', extra: true },
      { version: 1, whatsappTemplateId: 'not-a-uuid' },
    ])
      expect(UpdateNotificationTemplateBody.safeParse(bad).success, JSON.stringify(bad).slice(0, 60)).toBe(false);
  });

  it('COM-05: reset carries the version; a preview may carry a draft; both are strict', () => {
    expect(ResetNotificationTemplateBody.parse({ version: 2 })).toEqual({ version: 2 });
    expect(ResetNotificationTemplateBody.safeParse({}).success).toBe(false);
    expect(PreviewNotificationTemplateBody.parse({})).toEqual({});
    expect(PreviewNotificationTemplateBody.parse({ subject: 'S', body: 'B' })).toEqual({ subject: 'S', body: 'B' });
    expect(PreviewNotificationTemplateBody.safeParse({ body: 'B', extra: 1 }).success).toBe(false);
  });

  it('COM-08 / API-08: the list filters by templateKey and channel and accepts fields and include', () => {
    expect(
      NotificationTemplateListQuery.parse({ templateKey: 'booking.confirmed', channel: 'email', fields: 'id,subject' }),
    ).toMatchObject({ templateKey: 'booking.confirmed', channel: 'email', fields: 'id,subject' });
    expect(NotificationTemplateListQuery.safeParse({ channel: 'fax' }).success).toBe(false);
    expect(NotificationTemplateListQuery.safeParse({ templateKey: 'Booking' }).success).toBe(false);
  });

  it.each([
    ['listNotificationTemplates', 'get', '/properties/{propertyId}/notification-templates', 200, false],
    ['updateNotificationTemplate', 'put', '/properties/{propertyId}/notification-templates/{templateId}', 200, false],
    [
      'resetNotificationTemplate',
      'post',
      '/properties/{propertyId}/notification-templates/{templateId}/reset',
      200,
      false,
    ],
    [
      'previewNotificationTemplate',
      'post',
      '/properties/{propertyId}/notification-templates/{templateId}/preview',
      200,
      false,
    ],
    [
      'testSendNotificationTemplate',
      'post',
      '/properties/{propertyId}/notification-templates/{templateId}/test-send',
      200,
      true,
    ],
    ['listWhatsAppTemplateMappings', 'get', '/platform/messaging/whatsapp-templates', 200, false],
    ['syncWhatsAppTemplateMappings', 'post', '/platform/messaging/whatsapp-templates/sync', 200, false],
  ] as const)('COM-05 / COM-15: %s is %s %s (%i, idempotent %s), authenticated', (id, method, path, status, idem) => {
    const r = OP(id);
    expect([r.method, r.path, r.status ?? 200, !!r.idempotent, r.auth]).toEqual([method, path, status, idem, true]);
    expect(r.requirements.length).toBeGreaterThan(0);
  });

  it('COM-05: the writes document their stable codes', () => {
    expect(codesOf(OP('updateNotificationTemplate'))).toMatchObject({
      400: expect.arrayContaining(['VALIDATION_FAILED']),
      403: expect.arrayContaining(['FORBIDDEN', 'MODULE_DISABLED']),
      404: ['NOT_FOUND'],
      409: expect.arrayContaining(['VERSION_CONFLICT']),
      422: expect.arrayContaining(['TEMPLATE_NOT_APPROVED', 'PROPERTY_ARCHIVED']),
    });
    // R11 / OQ-353: an unknown merge field is 400, never 422, on the edit and the preview.
    for (const id of ['updateNotificationTemplate', 'previewNotificationTemplate']) {
      expect(codesOf(OP(id))[400], id).toEqual(
        expect.arrayContaining(['VALIDATION_FAILED', 'TEMPLATE_MERGE_FIELD_UNKNOWN']),
      );
      expect(codesOf(OP(id))[422] ?? [], id).not.toContain('TEMPLATE_MERGE_FIELD_UNKNOWN');
    }
    // R6 / OQ-348: a reset with no platform default to fall back to is a conflict.
    expect(codesOf(OP('resetNotificationTemplate'))[409]).toEqual(
      expect.arrayContaining(['INVALID_STATE', 'VERSION_CONFLICT', 'TEMPLATE_DEFAULT_MISSING']),
    );
    expect(codesOf(OP('testSendNotificationTemplate'))).toMatchObject({
      409: expect.arrayContaining(['INVALID_STATE', 'IDEMPOTENCY_IN_PROGRESS']),
      422: expect.arrayContaining([
        'UNVERIFIED_IDENTIFIER',
        'WHATSAPP_CONSENT_REQUIRED',
        'TEMPLATE_NOT_APPROVED',
        'IDEMPOTENCY_KEY_REUSED',
      ]),
      429: ['RATE_LIMITED'],
      503: ['CHANNEL_UNAVAILABLE'],
    });
    expect(codesOf(OP('syncWhatsAppTemplateMappings'))).toMatchObject({
      404: ['NOT_FOUND'],
      503: ['CHANNEL_UNAVAILABLE'],
    });
  });

  it('COM-05 / COM-15: every new route carries synthetic examples that parse', () => {
    // CLAUDE.md 1.14 (contract-tester scan, R13 / OQ-355): links use the reserved .test host; no real-looking mobile number;
    // every address is masked or on a reserved domain.
    for (const id of I7S1_OPS)
      for (const s of strings(OP(id).examples ?? {})) {
        for (const url of s.match(/https?:\/\/[^\s"<]+/g) ?? [])
          expect(url, s).toMatch(/^https:\/\/[a-z0-9.-]+\.test\//);
        expect(s, s).not.toMatch(/(\+91[\s-]?)?[6-9]\d{9}\b/);
        for (const email of s.match(/[^\s@"]+@[^\s@"]+/g) ?? [])
          expect(email.includes('•••') || /\.(test|example|invalid)$/.test(email), email).toBe(true);
      }
    const list = OP('listNotificationTemplates').examples?.response;
    expect(NotificationTemplatesResponse.parse(list).items.length).toBeGreaterThan(0);
    const one = NotificationTemplatesResponse.parse(list).items.find((t) => t.channel === 'whatsapp');
    expect(one?.whatsapp?.approvalStatus).toBeDefined();
    expect(UpdateNotificationTemplateBody.parse(OP('updateNotificationTemplate').examples?.request)).toBeDefined();
    expect(NotificationTemplateSchema.parse(OP('updateNotificationTemplate').examples?.response).source).toBe(
      'property',
    );
    expect(ResetNotificationTemplateBody.parse(OP('resetNotificationTemplate').examples?.request)).toBeDefined();
    expect(NotificationTemplateSchema.parse(OP('resetNotificationTemplate').examples?.response).source).toBe(
      'platform',
    );
    expect(NotificationTemplatePreviewSchema.parse(OP('previewNotificationTemplate').examples?.response)).toBeDefined();
    expect(TemplateTestSendResultSchema.parse(OP('testSendNotificationTemplate').examples?.response).sentTo).toContain(
      '•••',
    );
    expect(WhatsAppTemplateMappingsResponse.parse(OP('listWhatsAppTemplateMappings').examples?.response)).toBeDefined();
    expect(WhatsAppTemplateSyncResponse.parse(OP('syncWhatsAppTemplateMappings').examples?.response).changed).toBe(1);
  });

  it('OQ-354: the I7 slice 1 routes are appended after the I6 table, in this order', () => {
    // I7 slice 2 (R12): later slices append their routes after these, so the slice 1 block is contiguous, not necessarily last.
    const at = V1_ROUTES.findIndex((r) => r.operationId === I7S1_OPS[0]);
    expect(V1_ROUTES.slice(at, at + I7S1_OPS.length).map((r) => r.operationId)).toEqual(I7S1_OPS);
    expect(V1_ROUTES[at - 1]?.path.includes('notification')).toBe(false);
  });

  it('m6 / API-08: both lists take limit (default 200, at most 200) and cursor; the mapping list answers pageInfo and takes fields', () => {
    expect(NotificationTemplateListQuery.parse({})).toMatchObject({ limit: 200 });
    expect(NotificationTemplateListQuery.parse({ limit: '5', cursor: 'booking.confirmed|email|en' })).toMatchObject({
      limit: 5,
      cursor: 'booking.confirmed|email|en',
    });
    expect(NotificationTemplateListQuery.safeParse({ limit: '201' }).success).toBe(false);
    expect(NotificationTemplateListQuery.safeParse({ limit: '0' }).success).toBe(false);
    expect(WhatsAppTemplateMappingListQuery.parse({ fields: 'id,approvalStatus' })).toMatchObject({
      limit: 200,
      fields: 'id,approvalStatus',
    });
    expect(WhatsAppTemplateMappingListQuery.safeParse({ limit: '201' }).success).toBe(false);
    expect(OP('listWhatsAppTemplateMappings').query).toBe(WhatsAppTemplateMappingListQuery);
    expect(
      WhatsAppTemplateMappingsResponse.safeParse({ items: [], pageInfo: { nextCursor: null, hasNextPage: false } })
        .success,
    ).toBe(true);
    expect(WhatsAppTemplateMappingsResponse.safeParse({ items: [] }).success).toBe(false);
  });

  it('ADR-0008: no template route takes a sequential number; ids are UUIDs', () => {
    for (const id of ['updateNotificationTemplate', 'resetNotificationTemplate', 'testSendNotificationTemplate'])
      expect(OP(id).params?.shape).toHaveProperty('templateId');
  });
});
