import { describe, expect, it } from 'vitest';
import messages from '../../messages/en.json';

/**
 * I6 slice 8 (R32 / OQ-294, BKG-12; NFR-15): both statement pages label a released booking deposit's ledger line by its string
 * `billing.statement.entryType.deposit_released`, never its code.
 */
const keys = messages as Record<string, string>;

describe('OQ-294 the deposit_released statement string', () => {
  it('OQ-294 / BKG-12: deposit_released reads "Deposit released"', () => {
    expect(keys['billing.statement.entryType.deposit_released']).toBe('Deposit released');
  });
});
