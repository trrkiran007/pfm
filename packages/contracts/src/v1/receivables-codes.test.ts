import { describe, expect, it } from 'vitest';
import { RCV_OPERATIONS } from './routes';

/** CLAUDE.md section 8: every stable code that a receivables write can answer is documented on its status. */
const ANSWERS: Record<string, Record<number, string[]>> = {
  createCollectingEntity: {
    404: ['NOT_FOUND'],
    409: ['CONFLICT', 'ENTITY_CHANGE_BLOCKED', 'ENTITY_CHANGE_PENDING', 'INVALID_STATE', 'VERSION_CONFLICT'],
  },
  updateCollectingEntity: {
    404: ['NOT_FOUND'],
    409: ['CONFLICT', 'ENTITY_CHANGE_BLOCKED', 'INVALID_STATE', 'VERSION_CONFLICT'],
  },
  updateBillingSettings: {
    404: ['FEATURE_DISABLED', 'NOT_FOUND'],
    409: ['CONFLICT', 'NUMBER_SERIES_IN_USE', 'VERSION_CONFLICT'],
  },
  openNumberSeries: { 404: ['NOT_FOUND'], 409: ['CONFLICT', 'INVALID_STATE'] },
  updateNumberSeries: {
    404: ['NOT_FOUND'],
    409: ['CONFLICT', 'NUMBER_SERIES_IN_USE', 'VERSION_CONFLICT'],
  },
};

describe('C1 the documented codes are those the receivables writes answer', () => {
  it.each(Object.entries(ANSWERS))('C1: %s', (operationId, expected) => {
    const route = RCV_OPERATIONS.find((r) => r.operationId === operationId)!;
    const codes = route.codes as Record<number, readonly string[]>;
    for (const [status, list] of Object.entries(expected))
      expect([...(codes[Number(status)] ?? [])].sort(), status).toEqual(list);
  });

  it('OQ-82: NUMBER_SERIES_EXHAUSTED is not an answer of any setup operation', () => {
    for (const route of RCV_OPERATIONS)
      expect(Object.values(route.codes ?? {}).flat(), route.operationId).not.toContain('NUMBER_SERIES_EXHAUSTED');
  });
});
