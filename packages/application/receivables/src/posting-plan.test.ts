import { describe, expect, it } from 'vitest';
import { parseLocalDate } from '@propsquare/shared-kernel';
import { billToOf, resolveIssuer, type EntityWindow } from './posting-plan';

const A = '0196f3a0-0000-7000-8000-0000000000a1';
const B = '0196f3a0-0000-7000-8000-0000000000b2';
const day = (s: string) => parseLocalDate(s);

const first: EntityWindow = { id: A, effectiveFrom: day('2026-04-01'), effectiveTo: null, cancelled: false };

describe('OQ-67 / BR-RWA-01 the entity that issues a document on the issue date', () => {
  it('BR-RWA-01: the entity in force on the issue date issues the document', () => {
    const r = resolveIssuer([first], day('2026-11-22'));
    expect(r).toEqual({ ok: true, value: first });
  });

  it('BR-RWA-01: with no entity at all, posting refuses with NO_COLLECTING_ENTITY', () => {
    const r = resolveIssuer([], day('2026-11-22'));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('NO_COLLECTING_ENTITY');
  });

  it('OQ-67: a change scheduled for tomorrow makes posting today refuse with ENTITY_CHANGE_PENDING', () => {
    const endingA: EntityWindow = { ...first, effectiveTo: day('2026-11-23') };
    const incoming: EntityWindow = { id: B, effectiveFrom: day('2026-11-23'), effectiveTo: null, cancelled: false };
    const r = resolveIssuer([endingA, incoming], day('2026-11-22'));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('ENTITY_CHANGE_PENDING');
  });

  it('BR-RWA-01 / OQ-67: on the effective day the new entity issues, and the old one no longer does', () => {
    const endingA: EntityWindow = { ...first, effectiveTo: day('2026-11-23') };
    const incoming: EntityWindow = { id: B, effectiveFrom: day('2026-11-23'), effectiveTo: null, cancelled: false };
    const r = resolveIssuer([endingA, incoming], day('2026-11-23'));
    expect(r).toEqual({ ok: true, value: incoming });
  });

  it('OQ-67: a cancelled change is not pending; the entity in force keeps issuing', () => {
    const cancelled: EntityWindow = {
      id: B,
      effectiveFrom: day('2026-11-23'),
      effectiveTo: null,
      cancelled: true,
    };
    const r = resolveIssuer([first, cancelled], day('2026-11-22'));
    expect(r).toEqual({ ok: true, value: first });
  });
});

describe('OQ-64 the bill-to person of an account', () => {
  it('OQ-64: an occupied unit is billed to its primary occupant', () => {
    expect(billToOf({ kind: 'unit', occupantMemberId: B }, new Map([[B, 'Synthetic Resident Two']]))).toEqual({
      memberId: B,
      name: 'Synthetic Resident Two',
    });
  });

  it('OQ-64: a vacant unit has no bill-to person (the account is still billed)', () => {
    expect(billToOf({ kind: 'unit', occupantMemberId: null }, new Map())).toBeNull();
  });

  it('OQ-64: a member account is billed to the member', () => {
    expect(billToOf({ kind: 'member', memberId: A }, new Map([[A, 'Synthetic Member One']]))).toEqual({
      memberId: A,
      name: 'Synthetic Member One',
    });
  });
});
