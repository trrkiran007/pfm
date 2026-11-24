import { describe, expect, it, vi } from 'vitest';
import type { PdfRenderer } from './pdf-renderer';
import { ChromiumInvoicePdfRenderer, invoicePdfDeps } from './invoice-pdf';

/**
 * BIL-07 / ADR-0003: a worker shutdown closes the headless browser. The composition hands the shutdown a close hook that
 * reaches the Chromium renderer, so the process does not exit with a browser still running.
 */
const S3 = { region: 'ap-south-1', bucket: 'propsquare-test' };

function fakePdf(): PdfRenderer & { close: ReturnType<typeof vi.fn> } {
  return { render: vi.fn(), close: vi.fn(async () => undefined) } as unknown as PdfRenderer & {
    close: ReturnType<typeof vi.fn>;
  };
}

describe('BIL-07 worker shutdown closes Chromium', () => {
  it('BIL-07: the composition close hook closes the headless browser once', async () => {
    const pdf = fakePdf();
    const deps = invoicePdfDeps(S3, () => undefined, 'http://localhost:3001', pdf);
    await deps.close();
    expect(pdf.close).toHaveBeenCalledTimes(1);
  });

  it('BIL-07: the renderer closes the browser it renders with, and a second close is harmless', async () => {
    const pdf = fakePdf();
    const renderer = new ChromiumInvoicePdfRenderer(pdf, 'http://localhost:3001');
    await renderer.close();
    await renderer.close();
    expect(pdf.close).toHaveBeenCalledTimes(2);
  });
});
