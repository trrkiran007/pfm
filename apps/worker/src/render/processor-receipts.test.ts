import { describe, expect, it, vi } from 'vitest';
import { renderProcessor, type RenderJobLike } from './processor';

/**
 * I5 slice 6 (RCT-01, RCT-06, OQ-128, CLAUDE.md section 10): the render queue's processor hands receipt jobs to the receipt
 * renderer (issued and cancelled), which renders the receipt's current state. The log line names ids and the outcome only.
 */
const TENANT = '0193a1c2-7b4e-7c1d-9f00-0000000000a1';
const PROPERTY = '0193a1c2-7b4e-7c1d-9f00-0000000000b1';
const RECEIPT = '0193a1c2-7b4e-7c1d-9f00-0000000000c9';
const EVENT = '0193a1c2-7b4e-7c1d-9f00-0000000000d1';
const job = (kind: string): RenderJobLike => ({
  data: { kind, tenantId: TENANT, propertyId: PROPERTY, subjectId: RECEIPT, eventId: EVENT },
  moveToDelayed: vi.fn(async () => undefined),
});
const invoices = { renderPosted: vi.fn(), renderCancelled: vi.fn() };

describe('RCT-01 receipt render jobs', () => {
  it('RCT-01 / RCT-06: receipt_issued and receipt_cancelled reach the receipt renderer with the receipt id; the log has ids only', async () => {
    const receipts = {
      renderIssued: vi.fn(async () => 'rendered' as const),
      renderCancelled: vi.fn(async () => 'current' as const),
    };
    const lines: Record<string, unknown>[] = [];
    const process = renderProcessor({ invoices: invoices as never, receipts, log: (l) => lines.push(l) });
    await process(job('receipt_issued'));
    await process(job('receipt_cancelled'));
    const input = { tenantId: TENANT, propertyId: PROPERTY, receiptId: RECEIPT, eventId: EVENT };
    expect(receipts.renderIssued).toHaveBeenCalledWith(input);
    expect(receipts.renderCancelled).toHaveBeenCalledWith(input);
    expect(invoices.renderPosted).not.toHaveBeenCalled();
    expect(lines.map((l) => [l.kind, l.receiptId, l.outcome])).toEqual([
      ['receipt_issued', RECEIPT, 'rendered'],
      ['receipt_cancelled', RECEIPT, 'current'],
    ]);
    expect(lines.every((l) => !('invoiceId' in l))).toBe(true);
  });

  it('RCT-01: a receipt job without a bound receipt renderer fails (the queue retries and dead-letters it), never silently', async () => {
    const process = renderProcessor({ invoices: invoices as never, log: () => undefined });
    await expect(process(job('receipt_issued'))).rejects.toThrow(/receipt renderer/);
  });
});
