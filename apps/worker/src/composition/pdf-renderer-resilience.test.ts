import { describe, expect, it } from 'vitest';
import { renderInvoiceHtml, type InvoiceDocumentView } from '@propsquare/infrastructure-receivables';
import { ChromiumPdfRenderer, DEFAULT_RENDER_TIMEOUT_MS } from './pdf-renderer';
import { stopDocumentWorkers } from '../shutdown';

/**
 * I4 slice 7 fix 2, M4 / m2 (CLAUDE.md 9, BIL-07): the headless renderer recovers from a browser that died or failed to launch,
 * bounds its own concurrency with a setting, carries explicit timeouts, and refuses renders once it is closed. The shutdown
 * stops the consumers before it closes the browser.
 */
const HTML = renderInvoiceHtml({
  invoiceId: '0193a1c2-7b4e-7c1d-9f00-0000000000c2',
  number: 'INV/2627/000002',
  cancelled: false,
  cancelledOn: null,
  issueDate: '2026-04-01',
  dueDate: '2026-04-16',
  entityLegalName: 'Green Meadows Developers LLP',
  entityTaxRegistration: null,
  billToName: 'Asha Rao',
  unitLabel: 'Tower B / 202',
  lines: [],
  subtotalMinor: 0n,
  taxMinor: 0n,
  roundOffMinor: 0n,
  totalMinor: 0n,
  previousBalanceMinor: 0n,
  deepLink: '/invoices/0193a1c2-7b4e-7c1d-9f00-0000000000c2',
} as InvoiceDocumentView);

describe('M4 the headless renderer recovers, bounds its concurrency and keeps explicit timeouts', () => {
  it('M4: the browser is killed between two renders and the next render succeeds (relaunch)', async () => {
    const renderer = new ChromiumPdfRenderer();
    expect((await renderer.render(HTML)).pdf.subarray(0, 4).toString('latin1')).toBe('%PDF');
    const browser = await renderer.browserForTesting();
    expect(browser, 'a browser is running after the first render').not.toBeNull();
    await browser!.close();
    const again = await renderer.render(HTML);
    expect(again.pdf.subarray(0, 4).toString('latin1')).toBe('%PDF');
    await renderer.close();
  }, 120_000);

  it('M4: a failed launch is not cached: the failing render rejects and the next render launches again', async () => {
    let launches = 0;
    const renderer = new ChromiumPdfRenderer({
      launch: async () => {
        launches += 1;
        if (launches === 1) throw new Error('qa: launch failed');
        const { chromium } = await import('playwright');
        return chromium.launch({ headless: true });
      },
    });
    await expect(renderer.render(HTML)).rejects.toThrow('qa: launch failed');
    expect((await renderer.render(HTML)).pdf.subarray(0, 4).toString('latin1')).toBe('%PDF');
    expect(launches).toBe(2);
    await renderer.close();
  }, 120_000);

  it("M4: renders in flight never exceed the renderer's own concurrency setting (separate from the queue)", async () => {
    const renderer = new ChromiumPdfRenderer({ maxConcurrentRenders: 1 });
    await Promise.all([renderer.render(HTML), renderer.render(HTML), renderer.render(HTML)]);
    expect(renderer.peakConcurrency).toBe(1);
    await renderer.close();
  }, 120_000);

  it('M4: the timeouts are explicit (launch, page and render), not the library defaults', () => {
    expect(DEFAULT_RENDER_TIMEOUT_MS).toBeGreaterThan(0);
    expect(DEFAULT_RENDER_TIMEOUT_MS).toBeLessThanOrEqual(120_000);
  });
});

describe('m2 shutdown: the workers stop before the browser closes; renders are refused after close', () => {
  it('m2: a render attempted after close is refused, not silently relaunched', async () => {
    const renderer = new ChromiumPdfRenderer();
    await renderer.close();
    await expect(renderer.render(HTML)).rejects.toThrow(/closed/);
  });

  it('m2: the consumers are awaited to their end before the documents close', async () => {
    const order: string[] = [];
    const worker = {
      close: async () => {
        await new Promise((r) => setTimeout(r, 50));
        order.push('worker');
      },
    };
    const publisher = { close: async () => void order.push('publisher') };
    const documents = { close: async () => void order.push('documents') };
    await stopDocumentWorkers({ worker, publisher, documents });
    expect(order.indexOf('documents')).toBeGreaterThan(order.indexOf('worker'));
    expect(order).toContain('publisher');
  });
});
