import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import messages from '../../messages/en.json';

/**
 * I6 slice 5 fix pass (OQ-271 / owner ruling R23, F9; NFR-15): both statement pages (staff and consumer) label each line by
 * `billing.statement.entryType.<entryType>`; every value the contract documents for StatementLine.entryType, booking_refund
 * included, has its string in messages/en.json.
 */
const keys = messages as Record<string, string>;
const spec = JSON.parse(
  readFileSync(
    join(__dirname, '..', '..', '..', '..', '..', 'packages', 'contracts', 'openapi', 'openapi.json'),
    'utf8',
  ),
) as { components: { schemas: Record<string, { properties: { entryType: { enum: string[] } } }> } };

describe('OQ-271 statement entry type strings', () => {
  it('OQ-271: booking_refund reads "Booking refund"', () => {
    expect(keys['billing.statement.entryType.booking_refund']).toBe('Booking refund');
  });

  it('NFR-15 / OQ-271: every documented StatementLine.entryType has its string', () => {
    const documented = spec.components.schemas.StatementLine!.properties.entryType.enum;
    expect(documented).toContain('booking_refund');
    expect(documented.filter((t) => !keys[`billing.statement.entryType.${t}`])).toEqual([]);
  });
});
