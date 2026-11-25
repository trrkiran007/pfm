import { describe, expect, it } from 'vitest';
import { localDateInZone, parseLocalDate, type LocalDate } from '@propsquare/shared-kernel';
import {
  blockersOfChange,
  cancelPendingChange,
  effectiveOn,
  editableFields,
  maskBankDetails,
  pendingOf,
  planChange,
  planFirstEntity,
  validateBankDetails,
  validateLegalName,
  validateTaxRegistration,
  type CollectingEntityFacts,
} from './collecting-entity';

const d = (s: string): LocalDate => parseLocalDate(s);
const fact = (
  id: string,
  effectiveFrom: string,
  extra: Partial<CollectingEntityFacts> = {},
): CollectingEntityFacts => ({
  id,
  effectiveFrom: d(effectiveFrom),
  cancelled: false,
  used: false,
  ...extra,
});

const BANK = {
  accountHolderName: 'Green Meadows Maintenance Trust',
  accountNumber: '123456789012',
  ifsc: 'TEST0001234',
  bankName: 'Synthetic Test Bank',
};

describe('RWA-01 bank details (validation and masking)', () => {
  it('RWA-01: a valid IFSC and a 6 to 18 digit account number are accepted', () => {
    const r = validateBankDetails(BANK);
    expect(r.ok).toBe(true);
  });

  it.each([
    ['IFSC without the fifth zero', { ifsc: 'TEST1000001' }],
    ['IFSC with a dotless i that would upper-case to I', { ifsc: 'ıEST0000001' }],
    ['IFSC too short', { ifsc: 'TEST0001' }],
    ['account number with letters', { accountNumber: '12345678ABCD' }],
    ['account number too short', { accountNumber: '12345' }],
    ['account number too long', { accountNumber: '1234567890123456789' }],
    ['empty holder name', { accountHolderName: '  ' }],
  ])('RWA-01: rejects %s', (_label, patch) => {
    const r = validateBankDetails({ ...BANK, ...patch });
    expect(r.ok).toBe(false);
  });

  it('RWA-01: masking keeps the last four digits only and never returns the full number', () => {
    const r = validateBankDetails(BANK);
    if (!r.ok) throw new Error('fixture invalid');
    const masked = maskBankDetails(r.value);
    expect(masked).toEqual({
      accountHolderName: BANK.accountHolderName,
      accountNumberMasked: 'XXXXXXXX9012',
      ifsc: BANK.ifsc,
      bankName: BANK.bankName,
    });
    expect(JSON.stringify(masked)).not.toContain('123456789012');
  });
});

describe('RWA-01 tax registration', () => {
  it('RWA-01: an absent registration is allowed (OQ-70: such an entity cannot post taxed lines)', () => {
    expect(validateTaxRegistration(null)).toEqual({ ok: true, value: null });
    expect(validateTaxRegistration('')).toEqual({ ok: true, value: null });
  });

  it('RWA-01: a GSTIN-shaped registration is accepted and stored in upper case', () => {
    const r = validateTaxRegistration('29abcde1234f1z5');
    expect(r.ok && r.value).toBe('29ABCDE1234F1Z5');
  });

  it('RWA-01: a malformed registration is rejected', () => {
    expect(validateTaxRegistration('NOT-A-GSTIN').ok).toBe(false);
  });

  it('D3: a dotless i in a registration is refused, not folded into the letter I (ASCII is checked before upper-casing)', () => {
    expect(validateTaxRegistration('29ABCDı1234F1Z5').ok).toBe(false);
  });
});

describe('RWA-01 the first collecting entity may be back-dated (OQ-67)', () => {
  it('RWA-01: the first entity takes an effective date in the past', () => {
    const r = planFirstEntity({ today: d('2026-11-22'), requested: d('2024-04-01') });
    expect(r.ok && r.value).toBe('2024-04-01');
  });

  it('RWA-01: the first entity defaults to today in the property timezone when no date is given', () => {
    const r = planFirstEntity({ today: d('2026-11-22') });
    expect(r.ok && r.value).toBe('2026-11-22');
  });

  it('RWA-01: a first entity dated in the future is refused (postings would have no entity)', () => {
    const r = planFirstEntity({ today: d('2026-11-22'), requested: d('2026-11-23') });
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
  });
});

describe('OQ-67 a change takes effect the next property-local day', () => {
  it('OQ-67: the change is effective the next local day, across a year end in the property zone', () => {
    // 2026-12-31T19:00Z is 2027-01-01 00:30 in Asia/Kolkata: "today" is 1 January, so the change is 2 January.
    const today = localDateInZone(new Date('2026-12-31T19:00:00Z'), 'Asia/Kolkata');
    expect(today).toBe('2027-01-01');
    const r = planChange({ today, live: [fact('e1', '2026-04-01')] });
    expect(r.ok && r.value.effectiveFrom).toBe('2027-01-02');
  });

  it('OQ-67: a leap-year day boundary is respected', () => {
    const r = planChange({ today: d('2028-02-28'), live: [fact('e1', '2026-04-01')] });
    expect(r.ok && r.value.effectiveFrom).toBe('2028-02-29');
  });

  it('OQ-67: a second change while one is pending is refused with ENTITY_CHANGE_PENDING', () => {
    const r = planChange({
      today: d('2026-11-22'),
      live: [fact('e1', '2026-04-01'), fact('e2', '2026-11-23')],
    });
    expect(!r.ok && r.error.code).toBe('ENTITY_CHANGE_PENDING');
  });

  it('OQ-67: a change on a property with no entity yet is not a change (the caller creates the first entity)', () => {
    const r = planChange({ today: d('2026-11-22'), live: [] });
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
  });

  it('OQ-67: an entity that is effective today is not pending; the change is pending only while in the future', () => {
    const live = [fact('e1', '2026-04-01'), fact('e2', '2026-11-23')];
    expect(pendingOf(live, d('2026-11-22'))?.id).toBe('e2');
    expect(pendingOf(live, d('2026-11-23'))).toBeNull();
  });
});

describe('RWA-01 which entity is effective on a date', () => {
  const live = [fact('e1', '2026-04-01'), fact('e2', '2026-11-23')];

  it('RWA-01: before the first entity there is none', () => {
    expect(effectiveOn([fact('e1', '2026-04-01')], d('2026-03-31'))).toBeNull();
  });

  it('RWA-01: the day before the change is the old entity; the change day is the new one', () => {
    expect(effectiveOn(live, d('2026-11-22'))?.id).toBe('e1');
    expect(effectiveOn(live, d('2026-11-23'))?.id).toBe('e2');
  });

  it('RWA-01: a cancelled entity never answers', () => {
    const withCancelled = [fact('e1', '2026-04-01'), fact('e2', '2026-11-23', { cancelled: true })];
    expect(effectiveOn(withCancelled, d('2026-12-01'))?.id).toBe('e1');
  });
});

describe('OQ-67 cancelling a pending change', () => {
  it('OQ-67: a pending change can be cancelled before its date', () => {
    const r = cancelPendingChange(fact('e2', '2026-11-23'), d('2026-11-22'));
    expect(r.ok).toBe(true);
  });

  it('OQ-67: an entity already in force cannot be cancelled (INVALID_STATE)', () => {
    const r = cancelPendingChange(fact('e2', '2026-11-23'), d('2026-11-23'));
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
  });
});

describe('OQ-67 the change guard (OQ-04): balance, advance and unfinished runs block a change', () => {
  it('OQ-67: nothing open means no blocker', () => {
    expect(blockersOfChange({ accountsWithBalance: 0, accountsWithAdvance: 0, unfinishedRuns: 0 })).toEqual([]);
  });

  it('OQ-71: an open balance blocks a change (open invoices mean balance > 0)', () => {
    expect(blockersOfChange({ accountsWithBalance: 2, accountsWithAdvance: 0, unfinishedRuns: 0 })).toEqual([
      'balance',
    ]);
  });

  it('OQ-71: an advance blocks a change even with no dues', () => {
    expect(blockersOfChange({ accountsWithBalance: 0, accountsWithAdvance: 1, unfinishedRuns: 0 })).toEqual([
      'advance',
    ]);
  });

  it('OQ-67: an unfinished invoice run blocks a change (the seam used from slice 5)', () => {
    expect(blockersOfChange({ accountsWithBalance: 0, accountsWithAdvance: 0, unfinishedRuns: 1 })).toEqual([
      'unfinished_run',
    ]);
  });
});

describe('ADM-04 / RWA-01 an entity is editable only while unused', () => {
  it('RWA-01: an unused entity may be patched', () => {
    expect(editableFields(fact('e1', '2026-04-01', { used: false }), { isFirst: true }).ok).toBe(true);
  });

  it('RWA-01: a used entity cannot be patched (INVALID_STATE)', () => {
    const r = editableFields(fact('e1', '2026-04-01', { used: true }), { isFirst: true });
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
  });

  it('RWA-01: the effective date of a later entity cannot be patched (it is the change date)', () => {
    const r = editableFields(fact('e2', '2026-11-23'), { isFirst: false });
    expect(r.ok && r.value.effectiveFrom).toBe(false);
  });

  it('RWA-01: the first entity may move its effective date, not into the future', () => {
    const r = editableFields(fact('e1', '2026-04-01'), { isFirst: true });
    expect(r.ok && r.value.effectiveFrom).toBe(true);
  });
});

describe('RWA-01 text is free of NUL characters and years are supported (400, never a database error)', () => {
  it('RWA-01: a legal name with a NUL character is refused by the domain', () => {
    expect(validateLegalName('Rules\u0000Trust').ok).toBe(false);
  });

  it('RWA-01: a bank field with a NUL character is refused by the domain', () => {
    expect(
      validateBankDetails({
        accountHolderName: 'Holder',
        accountNumber: '100200300400',
        ifsc: 'TEST0000001',
        bankName: 'Synthetic\u0000Bank',
      }).ok,
    ).toBe(false);
  });

  it('RWA-01: an effective date before the supported years (2000) is refused by the domain', () => {
    const r = planFirstEntity({ today: parseLocalDate('2026-11-22'), requested: parseLocalDate('1999-04-01') });
    expect(r.ok).toBe(false);
  });
});
