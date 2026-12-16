import { describe, expect, it } from 'vitest';
import { NotificationRequestedPayloadSchema } from '../events/communications';
import { V1_ROUTES } from './routes';

/**
 * I7 slice 1 contract-tester gaps, placed by the fix pass (R13 / OQ-355).
 * - OQ-345 limits the slice 0 suite does not pin (mutants C1 and C6): keys up to 64 characters, `*Minor` up to 19 digits.
 * - C2 / ADR-0008: every I7 slice 1 route has examples whose links carry UUIDs (the synthetic-data scan itself is in
 *   communications.test.ts, whose example test now checks it).
 */
const ID = '0195f3a0-0000-7000-8000-000000000001';
const base = {
  templateKey: 'booking.confirmed',
  idempotencyKey: ID,
  recipient: { kind: 'member', memberId: ID },
  channel: null,
  unitId: null,
};
const ok = (data: Record<string, unknown>) => NotificationRequestedPayloadSchema.safeParse({ ...base, data }).success;

describe('OQ-345 the template data limits', () => {
  it('OQ-345: a data key is at most 64 characters', () => {
    expect(ok({ [`k${'a'.repeat(63)}`]: 'code' })).toBe(true);
    expect(ok({ [`k${'a'.repeat(64)}`]: 'code' })).toBe(false);
  });

  it('OQ-345: *Minor is at most 19 digits and fits a bigint', () => {
    expect(ok({ totalMinor: '9223372036854775807' })).toBe(true);
    expect(ok({ totalMinor: '9223372036854775808' })).toBe(false);
    expect(ok({ totalMinor: '1'.padEnd(20, '0') })).toBe(false);
    expect(ok({ totalMinor: '1'.padEnd(25, '0') })).toBe(false);
  });
});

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

describe('C2 / ADR-0008 the I7 slice 1 examples', () => {
  const all = I7S1_OPS.flatMap((id) => {
    const r = V1_ROUTES.find((x) => x.operationId === id);
    if (!r) throw new Error(`route ${id} missing`);
    return strings(r.examples ?? {});
  });

  it('C2: every route has examples', () => {
    for (const id of I7S1_OPS) expect(V1_ROUTES.find((x) => x.operationId === id)?.examples, id).toBeDefined();
  });

  it('ADR-0008: example links carry UUIDs, never a document number', () => {
    for (const s of all)
      for (const url of s.match(/https?:\/\/[^\s"<]+/g) ?? [])
        expect(url).toMatch(/\/[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('COM-05: the preview example link follows the sample deep-link path (/me/bookings/{id})', () => {
    const preview = V1_ROUTES.find((x) => x.operationId === 'previewNotificationTemplate');
    const text = strings(preview?.examples?.response ?? {}).join('\n');
    // The renderer's sample value for booking.link is https://app.propsquare.test/me/bookings/<id>.
    expect(text).toContain('https://app.propsquare.test/me/bookings/');
  });
});
