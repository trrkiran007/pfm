import { describe, expect, it } from 'vitest';
import { EVENT_TYPE_RE } from './envelope';
import { CollectingEntityChangedPayloadSchema, RECEIVABLES_EVENT_SCHEMAS } from './receivables';

const ID = '0195f3a0-0000-7000-8000-000000000001';

describe('RWA-01 receivables event payloads (ADR-0006, CLAUDE.md section 9)', () => {
  it('RWA-01: collecting-entity.changed.v1 carries ids and dates only, and its type follows the envelope rule', () => {
    expect(EVENT_TYPE_RE.test('receivables.collecting-entity.changed.v1')).toBe(true);
    expect(Object.keys(RECEIVABLES_EVENT_SCHEMAS)).toEqual(['receivables.collecting-entity.changed.v1']);
  });

  it('RWA-01: a scheduled change parses with its dates', () => {
    const p = { collectingEntityId: ID, change: 'scheduled', effectiveFrom: '2026-11-23', effectiveTo: null };
    expect(CollectingEntityChangedPayloadSchema.parse(p)).toEqual(p);
  });

  it('RWA-01 / ADR-0008: a payload with a bank, name or number field is stripped, never carried on the event', () => {
    const parsed = CollectingEntityChangedPayloadSchema.parse({
      collectingEntityId: ID,
      change: 'created',
      effectiveFrom: '2026-11-22',
      effectiveTo: null,
      legalName: 'Green Meadows Maintenance Trust',
      accountNumber: '123456789012',
    });
    expect(parsed).not.toHaveProperty('legalName');
    expect(parsed).not.toHaveProperty('accountNumber');
  });

  it('RWA-01: the schema has no personal, bank or document-number fields at all', () => {
    const keys = Object.keys(CollectingEntityChangedPayloadSchema.shape);
    expect(keys.filter((k) => /name|bank|account|ifsc|number|tax|email|phone/i.test(k))).toEqual([]);
  });

  it('RWA-01: a date that is not a calendar date is rejected', () => {
    expect(() =>
      CollectingEntityChangedPayloadSchema.parse({
        collectingEntityId: ID,
        change: 'updated',
        effectiveFrom: '2026-13-01',
        effectiveTo: null,
      }),
    ).toThrow();
  });
});
