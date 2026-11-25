import { chromium, type Browser, type Route } from 'playwright';

/**
 * BIL-07 / BIL-13 renderer port (ADR-0003, OQ-79): HTML in, PDF bytes out. The adapter below is headless Chromium with
 * JavaScript disabled and every network request refused; the document is the only thing it loads. It lives in the worker's
 * composition root (CLAUDE.md section 2: adapters are bound here, the consumers see only the application port).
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

/** M4: explicit timeouts, in milliseconds (never the library defaults). */
export const DEFAULT_LAUNCH_TIMEOUT_MS = 60_000;
export const DEFAULT_RENDER_TIMEOUT_MS = 30_000;
/** M4: renders in flight at once, a setting of the renderer and separate from the consumer queue's concurrency. */
export const DEFAULT_MAX_CONCURRENT_RENDERS = 2;

export interface ChromiumPdfRendererOptions {
  readonly observe?: (observation: RenderObservation) => void;
  readonly maxConcurrentRenders?: number;
  readonly renderTimeoutMs?: number;
  /** How the browser is launched (default: headless Chromium with the launch timeout). */
  readonly launch?: () => Promise<Browser>;
}

/** The message of an operation on a browser, page or context that is gone: the browser is relaunched once for it. */
const CLOSED_TARGET = /has been closed|Target closed|Browser closed|Connection closed|disconnected/i;

/**
 * Chromium is launched lazily and shared by the renders of this process; each render gets its own context, closed after its
 * PDF is written. A browser that died is discarded, a failed launch is not cached, and a closed target is retried once on a
 * fresh browser. Once closed, the renderer refuses every render.
 */
export class ChromiumPdfRenderer implements PdfRenderer {
  private browser: Promise<Browser> | null = null;
  private closed = false;
  private inFlight = 0;
  private peak = 0;
  private readonly waiting: Array<() => void> = [];
  private readonly maxInFlight: number;
  private readonly renderTimeoutMs: number;
  private readonly launcher: () => Promise<Browser>;

  constructor(private readonly options: ChromiumPdfRendererOptions = {}) {
    this.maxInFlight = Math.max(1, options.maxConcurrentRenders ?? DEFAULT_MAX_CONCURRENT_RENDERS);
    this.renderTimeoutMs = options.renderTimeoutMs ?? DEFAULT_RENDER_TIMEOUT_MS;
    this.launcher = options.launch ?? (() => chromium.launch({ headless: true, timeout: DEFAULT_LAUNCH_TIMEOUT_MS }));
  }

  /** The most renders this renderer ever had in flight at once (a measure for tests and the log). */
  get peakConcurrency(): number {
    return this.peak;
  }

  /** Test-only: the running browser, or null when none is running. */
  async browserForTesting(): Promise<Browser | null> {
    return this.browser ? this.browser.catch(() => null) : null;
  }

  private launch(): Promise<Browser> {
    if (!this.browser) {
      const started = this.launcher();
      this.browser = started;
      // A failed launch is not cached; a browser that disconnects is forgotten so the next render launches a new one.
      started.then(
        (b) => {
          b.on('disconnected', () => {
            if (this.browser === started) this.browser = null;
          });
        },
        () => {
          if (this.browser === started) this.browser = null;
        },
      );
    }
    return this.browser;
  }

  private async discardBrowser(): Promise<void> {
    const current = this.browser;
    this.browser = null;
    if (current) await (await current.catch(() => null))?.close().catch(() => undefined);
  }

  /** M4: at most maxConcurrentRenders renders hold a browser context at once; the rest wait their turn. */
  private async slot<T>(work: () => Promise<T>): Promise<T> {
    if (this.closed) throw new Error('the PDF renderer is closed (BIL-07 shutdown)');
    while (this.inFlight >= this.maxInFlight) await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.inFlight += 1;
    this.peak = Math.max(this.peak, this.inFlight);
    try {
      return await work();
    } finally {
      this.inFlight -= 1;
      this.waiting.shift()?.();
    }
  }

  async render(html: string): Promise<RenderedPdf> {
    return this.slot(async () => {
      try {
        return await this.renderOnce(html);
      } catch (e) {
        if (this.closed || !(e instanceof Error) || !CLOSED_TARGET.test(e.message)) throw e;
        await this.discardBrowser();
        return this.renderOnce(html);
      }
    });
  }

  private async renderOnce(html: string): Promise<RenderedPdf> {
    const browser = await this.launch();
    const context = await browser.newContext({
      javaScriptEnabled: false,
      serviceWorkers: 'block',
      acceptDownloads: false,
    });
    context.setDefaultTimeout(this.renderTimeoutMs);
    const requests = { allowed: 0, blocked: 0 };
    try {
      // Every request is refused: the inline document is not a request, so nothing may be fetched.
      await context.route('**/*', (route: Route) => {
        requests.blocked += 1;
        return route.abort('blockedbyclient');
      });
      const page = await context.newPage();
      await page.setContent(html, { waitUntil: 'load', timeout: this.renderTimeoutMs });
      this.options.observe?.({
        textBeforePdf: (await page.evaluate('document.body ? document.body.innerText : ""')) as string,
        requests: { ...requests },
      });
      const pdf = await page.pdf({
        format: 'A4',
        printBackground: true,
        preferCSSPageSize: false,
      });
      return { pdf, requests, javaScriptEnabled: false };
    } finally {
      await context.close().catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.discardBrowser();
  }
}
