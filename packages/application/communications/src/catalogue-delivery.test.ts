import { describe, expect, it } from 'vitest';
import { RECEIPT_ATTACHMENT_KEYS, receiptAttachmentOf } from './dispatch';
import { resolveNotices, type NoticeFactsDeps } from './notice-facts';

/**
 * I7 slice 5 (COM-02, OQ-322, OQ-332): what dispatch adds for the completed catalogue: the names a staff notice shows (the
 * member it is about and the payer, read through residency's published query in the same batched read as the recipients) and
 * which notices attach the receipt PDF (by UUID; never a number, never the verification token).
 */
const ID = (n: number) => `0195f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const TENANT = ID(1);
const PROPERTY = ID(2);

function deps(reads: string[][]): NoticeFactsDeps {
  return {
    webBaseUrl: 'https://app.propsquare.test',
    properties: {
      facts: async (_t, list) =>
        list.map((id) => ({
          id,
          name: 'Synthetic Meadows',
          status: 'active' as const,
          timezone: 'Asia/Kolkata',
          notificationTypes: [],
        })),
    } as NoticeFactsDeps['properties'],
    members: {
      getMembers: async (_t, _p, list) => {
        reads.push([...list]);
        return list.map((id) => ({
          id,
          name: `Member ${id.slice(-2)}`,
          email: null,
          mobile: null,
          status: 'active',
        }));
      },
    },
    staffNames: { displayNames: async (_t, list) => new Map(list.map((id) => [id, 'Staff Person'] as const)) },
    display: {
      invoices: async () => [],
      receipts: async () => [],
      payments: async () => [],
      bookings: async () => [],
      unitCodes: async () => new Map(),
      tenantName: async () => null,
    },
  };
}

describe('OQ-332 staff notices name the member and the payer', () => {
  it('OQ-332: memberId and payerMemberId of a staff notice resolve to names in one batched member read with the recipients', async () => {
    const reads: string[][] = [];
    const [a, b] = await resolveNotices(deps(reads), TENANT, [
      {
        propertyId: PROPERTY,
        recipient: { kind: 'user', id: ID(10) },
        unitId: null,
        data: { bookingId: ID(20), memberId: ID(31) },
      },
      {
        propertyId: PROPERTY,
        recipient: { kind: 'member', id: ID(32) },
        unitId: null,
        data: { paymentId: ID(21), payerMemberId: ID(33) },
      },
    ]);
    expect(a?.facts.memberName).toBe('Member 31');
    expect(a?.facts.recipientName).toBe('Staff Person');
    expect(b?.facts.payerName).toBe('Member 33');
    expect(b?.facts.recipientName).toBe('Member 32');
    expect(reads).toHaveLength(1);
    expect([...(reads[0] ?? [])].sort()).toEqual([ID(31), ID(32), ID(33)].sort());
  });

  it('OQ-332: a name that is not readable stays absent (the render then refuses; never blank)', async () => {
    const d = deps([]);
    const [r] = await resolveNotices({ ...d, members: { getMembers: async () => [] } }, TENANT, [
      { propertyId: PROPERTY, recipient: { kind: 'user', id: ID(10) }, unitId: null, data: { memberId: ID(31) } },
    ]);
    expect(r?.facts.memberName ?? null).toBeNull();
  });
});

describe('OQ-322 the receipt notice attaches the receipt PDF by email', () => {
  it('OQ-322: the issued, provisional, cancelled and duplicate receipt notices attach; nothing else does', () => {
    expect([...RECEIPT_ATTACHMENT_KEYS].sort()).toEqual([
      'receivables.receipt.cancelled',
      'receivables.receipt.duplicate',
      'receivables.receipt.issued',
      'receivables.receipt.provisional',
    ]);
    expect(receiptAttachmentOf('receivables.receipt.issued', 'email', { receiptId: ID(40) })).toEqual({
      receiptId: ID(40),
      reprintId: null,
    });
    expect(
      receiptAttachmentOf('receivables.receipt.duplicate', 'email', { receiptId: ID(40), reprintId: ID(41) }),
    ).toEqual({ receiptId: ID(40), reprintId: ID(41) });
  });

  it('OQ-322: WhatsApp sends the link only (no attachment); a notice without a receipt UUID attaches nothing', () => {
    expect(receiptAttachmentOf('receivables.receipt.issued', 'whatsapp', { receiptId: ID(40) })).toBeNull();
    expect(receiptAttachmentOf('receivables.receipt.issued', 'email', { receiptId: 'RC/2026-27/000007' })).toBeNull();
    expect(receiptAttachmentOf('receivables.invoice.issued', 'email', { receiptId: ID(40) })).toBeNull();
  });
});

// ---- contract-tester additions (I7 slice 5 mutation review) ----
describe('OQ-322 the copy is asked for only by a duplicate notice (mutation review)', () => {
  it('OQ-322: an issued, provisional or cancelled notice attaches the receipt itself even when its data names a reprint (A03)', () => {
    for (const key of [
      'receivables.receipt.issued',
      'receivables.receipt.provisional',
      'receivables.receipt.cancelled',
    ])
      expect(receiptAttachmentOf(key, 'email', { receiptId: ID(40), reprintId: ID(41) })).toEqual({
        receiptId: ID(40),
        reprintId: null,
      });
    expect(
      receiptAttachmentOf('receivables.receipt.duplicate', 'email', { receiptId: ID(40), reprintId: 'copy-1' }),
    ).toEqual({
      receiptId: ID(40),
      reprintId: null,
    });
  });
});
