import { RECEIPT_REPRINT_REQUESTED_V1, RENDER_PRIORITY, type EventEnvelope } from '@propsquare/contracts';
import { DelayedError } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import { renderProcessor, type RenderJobLike } from './processor';
import { RenderQueuePublisher, type RenderQueueJob } from './publisher';

/**
 * I5 slice 9 fix (RCT-07, owner ruling R5, C8, C9): a duplicate copy is a `receipt_copy` job of the render queue. The publisher
 * adds it at a lower BullMQ priority (first renders carry none, so they are always taken first); the processor hands it to the
 * copy renderer and keeps at most one copy in flight per worker: a second copy is delayed (no attempt spent) while one renders,
 * and a copy the renderer finds busy (another worker holds the property's copy lease) is delayed too. First renders are never
 * delayed by a copy. Ids only in the log.
 */
const TENANT = '0193a1c2-7b4e-7c1d-9f00-0000000000a1';
const PROPERTY = '0193a1c2-7b4e-7c1d-9f00-0000000000b1';
const RECEIPT = '0193a1c2-7b4e-7c1d-9f00-0000000000c9';
const REPRINT = '0193a1c2-7b4e-7c1d-9f00-0000000000e9';
const EVENT = '0193a1c2-7b4e-7c1d-9f00-0000000000d1';
const job = (kind: string, subjectId = RECEIPT): RenderJobLike & { moveToDelayed: ReturnType<typeof vi.fn> } => ({
  data: { kind, tenantId: TENANT, propertyId: PROPERTY, subjectId, eventId: EVENT },
  moveToDelayed: vi.fn(async () => undefined),
});
const invoices = { renderPosted: vi.fn(), renderCancelled: vi.fn() };

describe('RCT-07 R5 the receipt_copy render job', () => {
  it('R5: a receipt_copy job renders the copy it names; the log names the copy, never a number', async () => {
    const receipts = {
      renderIssued: vi.fn(async () => 'rendered' as const),
      renderCancelled: vi.fn(async () => 'rendered' as const),
      renderReprint: vi.fn(async () => 'rendered' as const),
    };
    const lines: Record<string, unknown>[] = [];
    const process = renderProcessor({ invoices: invoices as never, receipts, log: (l) => lines.push(l) });
    await process(job('receipt_copy', REPRINT));
    expect(receipts.renderReprint).toHaveBeenCalledWith({
      tenantId: TENANT,
      propertyId: PROPERTY,
      reprintId: REPRINT,
      eventId: EVENT,
    });
    expect(lines.map((l) => [l.kind, l.reprintId, l.outcome])).toEqual([['receipt_copy', REPRINT, 'rendered']]);
  });

  it('R5: while one copy renders a second copy is delayed without an attempt; a first render is not held back', async () => {
    let release!: () => void;
    const held = new Promise<'rendered'>((r) => (release = () => r('rendered')));
    const receipts = {
      renderIssued: vi.fn(async () => 'rendered' as const),
      renderCancelled: vi.fn(async () => 'rendered' as const),
      renderReprint: vi.fn(() => held),
    };
    const process = renderProcessor({ invoices: invoices as never, receipts, log: () => undefined, busyDelayMs: 1 });
    const first = process(job('receipt_copy', REPRINT));
    const second = job('receipt_copy', REPRINT);
    await expect(process(second)).rejects.toBeInstanceOf(DelayedError);
    expect(second.moveToDelayed).toHaveBeenCalledTimes(1);
    expect(receipts.renderReprint).toHaveBeenCalledTimes(1);
    await process(job('receipt_issued'));
    expect(receipts.renderIssued).toHaveBeenCalledTimes(1);
    release();
    await first;
    // The slot is free again.
    await process(job('receipt_copy', REPRINT));
    expect(receipts.renderReprint).toHaveBeenCalledTimes(2);
  });

  it('R5 / C8: a copy the renderer finds busy (another worker holds the copy lease) is delayed, not failed', async () => {
    const receipts = {
      renderIssued: vi.fn(),
      renderCancelled: vi.fn(),
      renderReprint: vi.fn(async () => 'in_progress' as const),
    };
    const process = renderProcessor({ invoices: invoices as never, receipts, log: () => undefined, busyDelayMs: 1 });
    const j = job('receipt_copy', REPRINT);
    await expect(process(j)).rejects.toBeInstanceOf(DelayedError);
    expect(j.moveToDelayed).toHaveBeenCalledTimes(1);
  });

  it('C9: a copy job without a bound copy renderer fails (retried, dead-lettered), never silently', async () => {
    const process = renderProcessor({
      invoices: invoices as never,
      receipts: { renderIssued: vi.fn(), renderCancelled: vi.fn() },
      log: () => undefined,
    });
    await expect(process(job('receipt_copy', REPRINT))).rejects.toThrow(/copy renderer/);
  });

  it('R5: the publisher adds a copy at the lower priority; a first render carries no priority', async () => {
    expect(RENDER_PRIORITY.receipt_copy).toBe(10);
    const added: RenderQueueJob[] = [];
    const publisher = new RenderQueuePublisher({ addBulk: async (jobs) => void added.push(...jobs) });
    const base = { occurredAt: '2026-11-27T10:00:00.000Z', tenantId: TENANT, propertyId: PROPERTY, traceparent: null };
    await publisher.publish([
      {
        ...base,
        id: '0193a1c2-7b4e-7c1d-9f00-0000000000f1',
        type: RECEIPT_REPRINT_REQUESTED_V1,
        aggregateId: RECEIPT,
        payload: { reprintId: REPRINT, receiptId: RECEIPT, kind: 'print' },
      },
      {
        ...base,
        id: '0193a1c2-7b4e-7c1d-9f00-0000000000f2',
        type: 'receivables.receipt.issued.v1',
        aggregateId: RECEIPT,
        payload: { receiptId: RECEIPT },
      },
    ] as EventEnvelope[]);
    expect(added.map((j) => [j.name, j.opts.priority, j.opts.jobId])).toEqual([
      ['receipt_copy', 10, '0193a1c2-7b4e-7c1d-9f00-0000000000f1'],
      ['receipt_issued', undefined, '0193a1c2-7b4e-7c1d-9f00-0000000000f2'],
    ]);
  });
});
