import { chromium, type Browser, type Route } from 'playwright';

/**
 * BIL-07 / BIL-13 renderer port (ADR-0003, OQ-79): HTML in, PDF bytes out. The adapter below is headless Chromium with
 * JavaScript disabled and every network request refused; the document is the only thing it loads.
 */
export interface RenderedPdf {
  readonly pdf: Buffer;
  /** Requests that Chromium tried to make: refused ones are counted, none is ever allowed. */
  readonly requests: { readonly allowed: number; readonly blocked: number };
  /** Whether the browsing context ran JavaScript; the production renderer always reports false. */
  readonly javaScriptEnabled: boolean;
}

export interface PdfRenderer {
  render(html: string): Promise<RenderedPdf>;
  /** Closes the browser this renderer runs; a renderer with nothing to close has no close (BIL-07 shutdown). */
  close?(): Promise<void>;
}

/**
 * Test-only observation of the production render path (BIL-07): the text the page shows just before it is printed. It is
 * taken in the same context the PDF is printed from, so a script that did not run leaves no trace in it.
 */
export interface RenderObservation {
  readonly textBeforePdf: string;
  /** The requests Chromium had tried by then: every one is refused, so `allowed` stays 0. */
  readonly requests: { readonly allowed: number; readonly blocked: number };
}

export interface ChromiumPdfRendererOptions {
  readonly observe?: (observation: RenderObservation) => void;
}

/** Chromium is launched once per process and shared; each render gets its own context, closed after the PDF is written. */
export class ChromiumPdfRenderer implements PdfRenderer {
  private browser: Promise<Browser> | null = null;

  constructor(private readonly options: ChromiumPdfRendererOptions = {}) {}

  private launch(): Promise<Browser> {
    this.browser ??= chromium.launch({ headless: true });
    return this.browser;
  }

  async render(html: string): Promise<RenderedPdf> {
    const browser = await this.launch();
    const context = await browser.newContext({
      javaScriptEnabled: false,
      serviceWorkers: 'block',
      acceptDownloads: false,
    });
    const requests = { allowed: 0, blocked: 0 };
    try {
      // Every request is refused: the inline document is not a request, so nothing may be fetched.
      await context.route('**/*', (route: Route) => {
        requests.blocked += 1;
        return route.abort('blockedbyclient');
      });
      const page = await context.newPage();
      await page.setContent(html, { waitUntil: 'load' });
      this.options.observe?.({
        textBeforePdf: (await page.evaluate('document.body ? document.body.innerText : ""')) as string,
        requests: { ...requests },
      });
      const pdf = await page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: false });
      return { pdf, requests, javaScriptEnabled: false };
    } finally {
      await context.close();
    }
  }

  async close(): Promise<void> {
    if (this.browser) await (await this.browser).close();
    this.browser = null;
  }
}
