import { newUser } from '@propsquare/domain-identity';
import { InvoiceDocumentService } from '@propsquare/application-receivables';
import { Argon2PasswordHasher, PgIdentityUnitOfWork } from '@propsquare/infrastructure-identity';
import { FakeReceivablesObjectStore } from '@propsquare/infrastructure-receivables';
import { UuidV7Generator } from '@propsquare/platform';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import type { DemoSeed } from '../../scripts/seed-core';
import { AxeBuilder as PlaywrightAxeBuilder } from '@axe-core/playwright';
import { chromium as playwrightChromium } from 'playwright';
import { drainInvoiceNotices, drainRunPosts, uowOf } from './e2e-worker';
import { drainMemberInvitations } from './consumers';
import { DEVICE, type Harness } from './harness';
import { acceptInviteRaw } from './world';

/**
 * E2E-02 browser harness (I4 slice 8 part 4): the web app is the production build, started on a free port against the API the
 * harness serves; Chromium is the one Playwright already has on disk, loaded from apps/web (the web app owns the browser
 * dependencies). Nothing here touches the dev containers, and no seed credential is read: the users are made here.
 */

const REPO_ROOT = resolve(__dirname, '../../../..');
export const WEB_DIR = join(REPO_ROOT, 'apps', 'web');
const WEB_MESSAGES = join(WEB_DIR, 'src', 'messages', 'en.json');

/** The production build folder, relative to apps/web: inside .next, which git and the lint, format and arch tools already skip. */
const WEB_DIST_DIR = '.next/e2e';

export const WIDTHS = [
  { label: '360x800', width: 360, height: 800 },
  { label: '1280x800', width: 1280, height: 800 },
] as const;

/** Structural types for the slice of Playwright and axe this journey uses (the pinned libraries are cast to it). */
export interface BrowserLocator {
  fill(value: string): Promise<void>;
  click(): Promise<void>;
  waitFor(options?: { state?: 'attached' | 'visible' | 'hidden' | 'detached'; timeout?: number }): Promise<void>;
  selectOption(value: { value?: string; label?: string }): Promise<string[]>;
  first(): BrowserLocator;
  /** I5 slice 8: checkbox, key presses and lookups inside a region. */
  check(): Promise<void>;
  press(key: string): Promise<void>;
  focus(): Promise<void>;
  getByRole(role: string, options?: { name?: string | RegExp; exact?: boolean }): BrowserLocator;
  getByLabel(text: string, options?: { exact?: boolean }): BrowserLocator;
  /** I5 slice 9 (additive): a file chosen in a file input (the settlement report upload). */
  setInputFiles(files: { name: string; mimeType: string; buffer: Buffer }): Promise<void>;
  /** I7 slice 9 fix pass (additive, R64 M1, R61): a field's value and a control's enabled state. */
  inputValue(): Promise<string>;
  isDisabled(): Promise<boolean>;
  isEnabled(): Promise<boolean>;
}
export interface BrowserPage {
  url(): string;
  goto(url: string, options?: { waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' }): Promise<unknown>;
  reload(): Promise<unknown>;
  close(): Promise<void>;
  waitForURL(url: string | RegExp, options?: { timeout?: number }): Promise<void>;
  waitForLoadState(state?: 'load' | 'domcontentloaded' | 'networkidle'): Promise<void>;
  waitForTimeout(ms: number): Promise<void>;
  waitForFunction(fn: string, arg?: unknown, options?: { timeout?: number }): Promise<unknown>;
  waitForSelector(selector: string, options?: { state?: 'attached' | 'visible'; timeout?: number }): Promise<unknown>;
  evaluate<T>(expression: string): Promise<T>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  getByLabel(text: string, options?: { exact?: boolean }): BrowserLocator;
  getByRole(role: string, options?: { name?: string | RegExp; exact?: boolean }): BrowserLocator;
  getByText(text: string, options?: { exact?: boolean }): BrowserLocator;
  keyboard: { press(key: string): Promise<void>; type(text: string): Promise<void> };
  bringToFront(): Promise<void>;
  /** I5 slice 8: every request the page makes (the verification page sends no token in a URL). */
  on(event: 'request', handler: (request: { url(): string }) => void): void;
  /** OQ-366 (additive): a frame committed a navigation (a new document, or a same-document route change). */
  on(event: 'framenavigated', handler: (frame: object) => void): void;
  /** Fix pass (B3, additive): the page's context (a PDF opened from the page arrives as a new page there). */
  context(): BrowserContext;
}
/** OQ-356: what waitIdle reads of a request (Playwright's Request). */
interface TrackedRequest {
  /** OQ-366 (additive): method and URL, for the waitIdle error (path only, never the query string). */
  method(): string;
  url(): string;
  resourceType(): string;
  isNavigationRequest(): boolean;
  frame(): object;
}
export interface BrowserContext {
  newPage(): Promise<BrowserPage>;
  close(): Promise<void>;
  route(
    url: RegExp | string,
    handler: (route: {
      request(): { url(): string; method(): string };
      fulfill(r: object): Promise<void>;
    }) => Promise<void>,
  ): Promise<void>;
  waitForEvent(event: 'page'): Promise<BrowserPage>;
  /** OQ-356 (additive): every request of the context's pages, to know what is still in flight. */
  on(event: 'request' | 'requestfinished' | 'requestfailed', handler: (request: TrackedRequest) => void): void;
  /** OQ-366 (additive): every page the context opens, to see its frames commit new documents. */
  on(event: 'page', handler: (page: BrowserPage) => void): void;
}
interface BrowserInstance {
  newContext(options: {
    viewport: { width: number; height: number };
    baseURL: string;
    locale: string;
  }): Promise<BrowserContext>;
  close(): Promise<void>;
}
interface AxeViolation {
  id: string;
  impact?: 'minor' | 'moderate' | 'serious' | 'critical' | null;
  help: string;
  nodes: unknown[];
}

export interface Credentials {
  readonly email: string;
  readonly password: string;
}
export interface Resident extends Credentials {
  readonly memberId: string;
  readonly unitId: string;
  readonly unitCode: string;
  readonly primary: boolean;
}

export interface TabAudit {
  readonly total: number;
  readonly unreached: string[];
  readonly noFocus: string[];
}

export interface Journey {
  readonly webOrigin: string;
  readonly staff: Credentials;
  readonly resident: Resident;
  /** The web app's message for a key (throws on an unknown key). */
  m(key: string): string;
  runId: string;
  invoiceId: string;
  /** The staff access token (tenant scope) the harness uses for reads; never printed. */
  readonly adminToken: string;
  todayIst(): string;
  fmt(template: string, values: Record<string, string | number>): string;
  /** m10: the amount as the page shows it, in the currency the API returned with it (never a constant). */
  money(minor: string | bigint, currency: string): string;
  /** I6 slice 10 (additive): `propertyId` picks the property entered after sign-in (default Green Meadows). */
  signIn(who: Credentials, propertyId?: string): Promise<{ context: BrowserContext; page: BrowserPage }>;
  waitIdle(page: BrowserPage): Promise<void>;
  waitForText(page: BrowserPage, text: string): Promise<void>;
  /** The signed links the browser requested (recorded by the route stub). */
  readonly signedLinks: string[];
  bodyText(page: BrowserPage): Promise<string>;
  driveWorkerUntil(page: BrowserPage, done: () => Promise<boolean>): Promise<void>;
  residentInvoice(): Promise<{ id: string; number: string; totalMinor: string; currency: string }>;
  residentAccountId(): Promise<string>;
  feePlanId(): Promise<string>;
  renderPdf(invoiceId: string): Promise<void>;
  axeRoutes(
    page: BrowserPage,
    routes: readonly string[],
    width: (typeof WIDTHS)[number],
  ): Promise<{ blocking: Array<Record<string, unknown>>; summary: Array<Record<string, unknown>> }>;
  tabAudit(page: BrowserPage, url: string): Promise<TabAudit>;
  /** I5 slice 8: axe on the page as it is now (the fake checkout step and the public page included). */
  axeHere(page: BrowserPage, label: string): Promise<Array<Record<string, unknown>>>;
  /**
   * I5 slice 8: a page of a fresh context with no one signed in (the public verification page). Fix pass (B6, additive): an
   * optional viewport (default 1280 x 800).
   */
  anonymousPage(viewport?: { readonly width: number; readonly height: number }): Promise<BrowserPage>;
  close(): Promise<void>;
}

/** Two free ports on the loopback interface, picked before the web build (its API base URL is set at build time). */
export async function pickPorts(): Promise<{ apiPort: number; webPort: number; webOrigin: string }> {
  const apiPort = await freePort();
  const webPort = await freePort();
  return { apiPort, webPort, webOrigin: `http://127.0.0.1:${webPort}` };
}

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const srv = createServer();
    srv.once('error', fail);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as AddressInfo;
      srv.close(() => ok(port));
    });
  });
}

/** Playwright and axe: pinned devDependencies of apps/api (E2E-02 browser only), typed to the slice this journey uses. */
function loadBrowserLibs(): {
  chromium: { launch(options: { headless: boolean }): Promise<BrowserInstance> };
  AxeBuilder: new (options: { page: BrowserPage }) => { analyze(): Promise<{ violations: AxeViolation[] }> };
} {
  return {
    chromium: playwrightChromium as unknown as ReturnType<typeof loadBrowserLibs>['chromium'],
    AxeBuilder: PlaywrightAxeBuilder as unknown as ReturnType<typeof loadBrowserLibs>['AxeBuilder'],
  };
}

function generatedPassword(): string {
  // CSPRNG, never logged: the value exists only in this process and is typed into the sign-in form.
  return `Bm-${randomBytes(18).toString('base64url')}-9z`;
}

function uniqueAddress(prefix: string): string {
  return `${prefix}.${randomBytes(4).toString('hex')}@example.test`;
}

/** The production build of the web app against the API origin (NEXT_PUBLIC_* is inlined at build time). */
function buildWeb(apiOrigin: string, distDir: string, webEnv: Record<string, string> = {}): void {
  // Next rewrites these two tracked files on every build; they are saved here and put back, byte for byte, after it.
  const tracked = ['next-env.d.ts', 'tsconfig.json'].map((f) => join(WEB_DIR, f));
  const saved = tracked.map((f) => readFileSync(f));
  try {
    runBuild(apiOrigin, distDir, webEnv);
  } finally {
    tracked.forEach((f, i) => writeFileSync(f, saved[i] ?? ''));
  }
}

function runBuild(apiOrigin: string, distDir: string, webEnv: Record<string, string>): void {
  const next = join(WEB_DIR, 'node_modules', 'next', 'dist', 'bin', 'next');
  const run = spawnSync(process.execPath, [next, 'build'], {
    cwd: WEB_DIR,
    env: {
      ...process.env,
      ...webEnv,
      NEXT_PUBLIC_API_BASE_URL: apiOrigin,
      NEXT_TELEMETRY_DISABLED: '1',
      PS_WEB_DIST_DIR: distDir,
    },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (run.status !== 0) {
    const tail = `${run.stdout ?? ''}${run.stderr ?? ''}`.split('\n').slice(-40).join('\n');
    throw new Error(`next build failed (${run.status}):\n${tail}`);
  }
}

async function startWeb(opts: {
  apiOrigin: string;
  distDir: string;
  port: number;
  origin: string;
}): Promise<ChildProcess> {
  const next = join(WEB_DIR, 'node_modules', 'next', 'dist', 'bin', 'next');
  const child = spawn(process.execPath, [next, 'start', '-p', String(opts.port), '-H', '127.0.0.1'], {
    cwd: WEB_DIR,
    env: {
      ...process.env,
      NEXT_PUBLIC_API_BASE_URL: opts.apiOrigin,
      NEXT_TELEMETRY_DISABLED: '1',
      PS_WEB_DIST_DIR: opts.distDir,
    },
    stdio: 'ignore',
  });
  const deadline = Date.now() + 120_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error('next start exited before it listened');
    try {
      const res = await fetch(`${opts.origin}/sign-in`);
      if (res.status === 200) return child;
    } catch {
      /* not listening yet */
    }
    if (Date.now() > deadline) {
      child.kill('SIGTERM');
      throw new Error('next start did not answer in time');
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

const todayFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kolkata',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const INTERACTIVE = `a[href], button, input:not([type="hidden"]), select, textarea, summary, [tabindex]:not([tabindex="-1"]), [role="button"], [role="link"], [role="tab"]`;

/** Marks every visible, enabled interactive control with an index and returns their labels (run in the page). */
const MARK_CONTROLS = `(() => {
  document.querySelectorAll('[data-ps-k]').forEach((el) => el.removeAttribute('data-ps-k'));
  const out = [];
  const visible = (el) => !el.closest('[hidden],[aria-hidden="true"],[inert]') && el.getClientRects().length > 0 && !el.disabled;
  const label = (el) => (el.getAttribute('aria-label') || el.textContent || el.name || el.id || el.tagName).trim().slice(0, 60);
  document.querySelectorAll(${JSON.stringify(INTERACTIVE)}).forEach((el) => {
    if (!visible(el)) return;
    el.setAttribute('data-ps-k', String(out.length));
    out.push(label(el) + ' [' + el.tagName.toLowerCase() + ']');
  });
  return out;
})()`;

/** The focused control's index and whether it shows a focus indicator (run in the page after each Tab). */
const FOCUSED = `(() => {
  const el = document.activeElement;
  if (!el || el === document.body || el === document.documentElement) return null;
  const cs = getComputedStyle(el);
  const outline = cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0;
  const shadow = cs.boxShadow !== 'none' && cs.boxShadow !== '';
  return { k: el.getAttribute('data-ps-k'), outline, shadow, style: cs.outlineStyle + '/' + cs.outlineWidth + '/' + cs.boxShadow.slice(0, 60) };
})()`;

export async function startJourney(opts: {
  h: Harness;
  seed: DemoSeed;
  apiPort: number;
  webPort: number;
  webOrigin: string;
  /** I5 slice 8: NEXT_PUBLIC_* values for this build (the fake gateway's checkout step). */
  webEnv?: Record<string, string>;
}): Promise<Journey> {
  const { h, seed } = opts;
  const apiOrigin = `http://127.0.0.1:${opts.apiPort}`;
  const ids = new UuidV7Generator();
  const today = () => todayFormat.format(new Date());

  // Staff and resident are made here (CLAUDE.md 14, E2): the platform does not let an operator invite into a seeded tenant,
  // so the first tenant admin of the seeded tenant is written as the seed writes its platform admin: a user row with a
  // hashed password and an active grant, through the identity unit of work. Everything after that goes through the API.
  const uow = new PgIdentityUnitOfWork({ pool: h.built.pool, kek: Buffer.alloc(32, 7), ids, clock: h.clock });
  const adminEmail = uniqueAddress('browser.admin');
  const adminPassword = generatedPassword();
  const admin = {
    ...newUser(ids.next(), { kind: 'email', value: adminEmail }, 'Browser Admin', h.clock.now()),
    passwordHash: await new Argon2PasswordHasher().hash(adminPassword),
  };
  await uow.run({ tenantId: null }, (tx) => tx.users.insert(admin));
  await uow.run({ tenantId: seed.tenantId }, (tx) =>
    tx.assignments.insert({
      id: ids.next(),
      tenantId: seed.tenantId,
      userId: admin.id,
      role: 'TENANT_ADMIN',
      propertyId: null,
      status: 'active',
      grantedBy: null,
    }),
  );
  const login = await h.post('/auth/login', null, { email: adminEmail, password: adminPassword, device: DEVICE });
  if (login.status !== 200) throw new Error(`admin sign in failed: ${login.status}`);
  const scoped = await h.post('/auth/context', login.body.accessToken as string, {
    tenantId: seed.tenantId,
    scope: 'tenant',
  });
  if (scoped.status !== 200) throw new Error(`admin context failed: ${scoped.status}`);
  const adminToken = scoped.body.accessToken as string;

  // The staff accountant on Green Meadows: invited by the admin, accepts with the generated password (IAM-03).
  const staffEmail = uniqueAddress('browser.accountant');
  const staffPassword = generatedPassword();
  const invited = await h.post('/tenant/invitations', adminToken, {
    email: staffEmail,
    role: 'ACCOUNTANT',
    propertyIds: [seed.greenId],
  });
  if (invited.status !== 201) throw new Error(`staff invite failed: ${invited.status} ${JSON.stringify(invited.body)}`);
  const staffAccepted = await acceptInviteRaw(h, staffEmail, {
    password: staffPassword,
    displayName: 'Browser Accountant',
  });
  if (staffAccepted.status !== 200) throw new Error(`staff accept failed: ${staffAccepted.status}`);

  // The resident: a member imported without a flat and invited through the outbox (MEM-05, M6), who accepts and is then
  // made the primary occupant of one flat through the residency API (MEM-03). A-101 stays with its seeded resident.
  const residentEmail = uniqueAddress('browser.resident');
  const residentPassword = generatedPassword();
  const csv = [
    'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary',
    `Browser Resident,,${residentEmail},en,,,,,,`,
  ].join('\n');
  const imported = await h
    .req('post', `/properties/${seed.greenId}/members/import?invite=true`, {
      token: adminToken,
      headers: { 'content-type': 'text/csv' },
    })
    .send(csv);
  if (imported.status !== 200)
    throw new Error(`resident import failed: ${imported.status} ${JSON.stringify(imported.body)}`);
  await drainMemberInvitations(h);
  const residentAccepted = await acceptInviteRaw(h, residentEmail, {
    password: residentPassword,
    displayName: 'Browser Resident',
  });
  if (residentAccepted.status !== 200) throw new Error(`resident accept failed: ${residentAccepted.status}`);

  const members = await h.get(`/properties/${seed.greenId}/members`, adminToken, { q: 'Browser Resident', limit: 10 });
  const memberId = (members.body.items as Array<{ id: string; name: string }>).find(
    (m) => m.name === 'Browser Resident',
  )?.id;
  if (!memberId) throw new Error('resident member not found');
  const units = await h.get(`/properties/${seed.greenId}/units`, adminToken, { limit: 200 });
  const unit =
    (units.body.items as Array<{ id: string; code: string }>).find((u) => u.code === 'B-101') ??
    (units.body.items as Array<{ id: string; code: string }>).find((u) => u.code !== 'A-101');
  if (!unit) throw new Error('no flat for the resident');
  const made = await h.post(`/properties/${seed.greenId}/units/${unit.id}/primary-contact`, adminToken, {
    memberId,
    effectiveDate: today(),
  });
  if (made.status !== 200 && made.status !== 201)
    throw new Error(`primary contact failed: ${made.status} ${JSON.stringify(made.body)}`);
  const occupancies = await h.get(`/properties/${seed.greenId}/units/${unit.id}/occupancies`, adminToken);
  const primary = (
    occupancies.body.items as Array<{ memberId: string; isPrimary: boolean; endDate: string | null }>
  ).some((o) => o.memberId === memberId && o.isPrimary && o.endDate === null);

  // The web app, built for this API origin and started on its port (the production build, in a folder of its own).
  // Relative to apps/web (Next joins an absolute distDir onto the project root): one fixed folder, rebuilt each run.
  const distDir = WEB_DIST_DIR;
  buildWeb(apiOrigin, distDir, opts.webEnv ?? {});
  const web = await startWeb({ apiOrigin, distDir, port: opts.webPort, origin: opts.webOrigin });

  const raw = JSON.parse(readFileSync(WEB_MESSAGES, 'utf8')) as Record<string, string>;
  const m = (key: string): string => {
    const value = raw[key];
    if (value === undefined) throw new Error(`no message for ${key}`);
    return value;
  };
  const fmt = (template: string, values: Record<string, string | number>) =>
    template.replace(/\{(\w+)\}/g, (_, k: string) => String(values[k] ?? `{${k}}`));
  /** m10: formatted in the currency the response carries; the paise are exact (no float division beyond 2^53). */
  const money = (minor: string | bigint, currency: string) => {
    const v = BigInt(minor);
    const rupees = new Intl.NumberFormat('en-IN', { style: 'currency', currency, minimumFractionDigits: 2 }).format(
      Number(v / 100n),
    );
    return rupees.replace(/\.00$/, `.${(v % 100n).toString().padStart(2, '0')}`);
  };

  const { chromium, AxeBuilder } = loadBrowserLibs();
  const browser = await chromium.launch({ headless: true });
  const contexts: BrowserContext[] = [];
  /** Every signed-link request the browser made (recorded by the route stub; the popup may become a download). */
  const signedLinks: string[] = [];

  /**
   * OQ-356: the requests each context's pages still have in flight. Playwright's "networkidle" fires once per document, so
   * after the first navigation waitForLoadState('networkidle') no longer waits for the reads a screen starts on a selection.
   */
  const inFlight = new WeakMap<BrowserContext, Map<TrackedRequest, number>>();
  const frameOf = (r: TrackedRequest) => {
    try {
      return r.frame();
    } catch {
      return null; // a service worker's request has no frame
    }
  };
  const track = (context: BrowserContext) => {
    /** Each open request with the time it started (for the waitIdle error). */
    const open = new Map<TrackedRequest, number>();
    inFlight.set(context, open);
    /** OQ-366: frames with a document navigation requested and not yet committed. */
    const documentPending = new WeakSet<object>();
    context.on('request', (r) => {
      const frame = frameOf(r);
      // A new document in a frame cancels the requests the old one still had open; the browser may not report them.
      if (frame && r.isNavigationRequest()) {
        for (const o of open.keys()) if (frameOf(o) === frame) open.delete(o);
        documentPending.add(frame);
      }
      if (r.resourceType() !== 'eventsource') open.set(r, Date.now());
    });
    // OQ-366: the old document keeps running until the new one commits, and what it starts in that gap (a Link prefetch,
    // a read of a screen it had just routed to) is cancelled with it and never reported finished or failed. When the frame
    // commits the new document, every request of that frame still open, other than the navigation itself, was the old
    // document's. A same-document route change (no document request pending) keeps its requests: OQ-356 waits for them.
    context.on('page', (page) =>
      page.on('framenavigated', (frame) => {
        if (!documentPending.has(frame)) return;
        documentPending.delete(frame);
        for (const o of open.keys()) if (frameOf(o) === frame && !o.isNavigationRequest()) open.delete(o);
      }),
    );
    context.on('requestfinished', (r) => open.delete(r));
    context.on('requestfailed', (r) => {
      open.delete(r);
      // A document request that fails (or turns into a download) commits nothing: the old document stays.
      const frame = frameOf(r);
      if (frame && r.isNavigationRequest()) documentPending.delete(frame);
    });
  };
  /** OQ-366: what is still open, for the error: method, URL without its query string (no token), age. */
  const describeOpen = (open: Map<TrackedRequest, number>) =>
    [...open].map(([r, since]) => `${r.method()} ${r.url().split(/[?#]/)[0]} (${Date.now() - since} ms)`).join('; ');
  /** Idle: no request in flight for IDLE_QUIET_MS (as networkidle, but on every call), then no loading placeholder. */
  const IDLE_QUIET_MS = 500;
  const waitIdle = async (page: BrowserPage) => {
    await page.waitForLoadState('networkidle');
    const open = inFlight.get(page.context());
    if (open) {
      const deadline = Date.now() + 30_000;
      let quietSince = Date.now();
      for (;;) {
        if (open.size > 0) quietSince = Date.now();
        else if (Date.now() - quietSince >= IDLE_QUIET_MS) break;
        if (Date.now() > deadline)
          throw new Error(
            `waitIdle: ${open.size} request(s) still in flight after 30 s on ${page.url().split('?')[0]}: ${describeOpen(open)}`,
          );
        await new Promise((ok) => setTimeout(ok, 25));
      }
    }
    await page.waitForFunction(`() => !document.querySelector('[aria-busy="true"]')`, undefined, { timeout: 30_000 });
  };
  const bodyText = (page: BrowserPage) => page.evaluate<string>('document.body.innerText');

  const journey: Journey = {
    webOrigin: opts.webOrigin,
    staff: { email: staffEmail, password: staffPassword },
    resident: {
      email: residentEmail,
      password: residentPassword,
      memberId,
      unitId: unit.id,
      unitCode: unit.code,
      primary,
    },
    m,
    runId: '',
    invoiceId: '',
    adminToken,
    todayIst: today,
    fmt,
    money,
    waitIdle,
    bodyText,
    signedLinks,
    async waitForText(page, text) {
      // The screen loads its data after the route changes, and the detail screen can re-render once more after its first
      // paint: the text must be on the screen at three checks in a row, not only once.
      let stable = 0;
      for (let i = 0; i < 120 && stable < 3; i++) {
        stable = (await bodyText(page)).includes(text) ? stable + 1 : 0;
        if (stable < 3) await page.waitForTimeout(250);
      }
      if (stable < 3) throw new Error(`text did not stay on the screen: ${text}`);
    },

    async signIn(who, propertyId = seed.greenId) {
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        baseURL: opts.webOrigin,
        locale: 'en-IN',
      });
      contexts.push(context);
      track(context);
      // Signed download links point at the object store's reserved host (no network here): the stub answers with a PDF.
      await context.route(/https:\/\/(downloads|objects)\.invalid\//, (route) => {
        signedLinks.push(route.request().url());
        return route.fulfill({ status: 200, contentType: 'application/pdf', body: '%PDF-1.4\n%synthetic\n%%EOF\n' });
      });
      const page = await context.newPage();
      await page.goto(`${opts.webOrigin}/sign-in`);
      await page.getByLabel(m('signIn.email')).fill(who.email);
      await page.getByLabel(m('signIn.password')).fill(who.password);
      await page.getByRole('button', { name: m('signIn.submit'), exact: true }).click();
      await page.waitForURL(/\/app\/properties/);
      const option = `tenant|${seed.tenantId}|${propertyId}`;
      await page.waitForSelector(`option[value="${option}"]`, { state: 'attached', timeout: 30_000 });
      await page.getByLabel(m('nav.switch')).selectOption({ value: option });
      await waitIdle(page);
      return { context, page };
    },

    async driveWorkerUntil(page, done) {
      // The run poster and the invoice notifier run from the outbox while the screen polls the run (I4 S6, S8).
      for (let i = 0; i < 180; i++) {
        await drainRunPosts(h, seed.greenId);
        await drainInvoiceNotices(h, seed.greenId);
        if (await done()) return;
        await page.waitForTimeout(1000);
      }
      throw new Error('the run did not reach posted in time');
    },

    async residentInvoice() {
      const login = await h.post('/auth/login', null, {
        email: residentEmail,
        password: residentPassword,
        device: DEVICE,
      });
      const token = (
        await h.post('/auth/context', login.body.accessToken as string, {
          tenantId: seed.tenantId,
          propertyId: seed.greenId,
          scope: 'tenant',
        })
      ).body.accessToken as string;
      const list = await h.get('/me/invoices', token, { propertyId: seed.greenId, limit: 50 });
      const items = list.body.items as Array<{ id: string; number: string; totalMinor: string; currency: string }>;
      if (items.length !== 1) throw new Error(`expected one invoice for the resident, found ${items.length}`);
      return items[0]!;
    },

    async residentAccountId() {
      const login = await h.post('/auth/login', null, {
        email: residentEmail,
        password: residentPassword,
        device: DEVICE,
      });
      const token = (
        await h.post('/auth/context', login.body.accessToken as string, {
          tenantId: seed.tenantId,
          propertyId: seed.greenId,
          scope: 'tenant',
        })
      ).body.accessToken as string;
      const accounts = await h.get('/me/accounts', token, { propertyId: seed.greenId });
      const id = (accounts.body.items as Array<{ id: string }>)[0]?.id;
      if (!id) throw new Error('no account for the resident');
      return id;
    },

    async feePlanId() {
      const plans = await h.get(`/properties/${seed.greenId}/fee-plans`, adminToken, { limit: 10 });
      const id = (plans.body.items as Array<{ id: string }>)[0]?.id;
      if (!id) throw new Error('no fee plan on Green Meadows');
      return id;
    },

    async renderPdf(invoiceId) {
      // The worker's invoice PDF step (BIL-07): the same use case the worker composes, with a stand-in renderer and the
      // in-memory object store. The PDF bytes are synthetic; the key is the UUID key the link is signed for.
      const service = new InvoiceDocumentService({
        uow: uowOf(h),
        objects: new FakeReceivablesObjectStore(h.clock),
        renderer: { renderInvoice: async () => new TextEncoder().encode('%PDF-1.4\n%synthetic\n%%EOF\n') },
        clock: h.clock,
        ids,
      });
      const outcome = await service.renderPosted({
        tenantId: seed.tenantId,
        propertyId: seed.greenId,
        invoiceId,
        eventId: ids.next(),
      });
      if (outcome !== 'rendered') throw new Error(`invoice PDF not rendered: ${outcome}`);
    },

    async axeRoutes(page, routes, width) {
      const blocking: Array<Record<string, unknown>> = [];
      const summary: Array<Record<string, unknown>> = [];
      for (const route of routes) {
        await page.setViewportSize({ width: width.width, height: width.height });
        await page.goto(`${opts.webOrigin}${route}`);
        await waitIdle(page);
        const result = await new AxeBuilder({ page }).analyze();
        // The per-route row of the report: route, width, violation count and impacts (no page content).
        const impacts = result.violations.map((v) => `${v.impact ?? 'unknown'}:${v.id}`);
        console.log(
          `axe-route ${width.label} ${route} violations=${result.violations.length} ${JSON.stringify(impacts)}`,
        );
        for (const v of result.violations) {
          const row = { route, width: width.label, id: v.id, impact: v.impact ?? 'unknown', nodes: v.nodes.length };
          summary.push(row);
          if (v.impact === 'serious' || v.impact === 'critical') blocking.push({ ...row, help: v.help });
        }
      }
      // The report's per-route, per-width violation list (ids and impacts only; no page content).
      return { blocking, summary };
    },

    async tabAudit(page, url) {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(url);
      await waitIdle(page);
      // Headless pages can lack OS focus, and then :focus rules do not match; the page is brought to the front first.
      await page.bringToFront();
      const labels = await page.evaluate<string[]>(MARK_CONTROLS);
      await page.evaluate('document.activeElement && document.activeElement.blur()');
      const reached = new Set<number>();
      const noFocus = new Set<number>();
      const styleOf = new Map<number, string>();
      const max = labels.length * 2 + 20;
      for (let i = 0; i < max; i++) {
        await page.keyboard.press('Tab');
        const focused = await page.evaluate<{
          k: string | null;
          outline: boolean;
          shadow: boolean;
          style: string;
        } | null>(FOCUSED);
        if (focused === null) {
          if (reached.size > 0) break;
          continue;
        }
        if (focused.k === null) continue;
        const k = Number(focused.k);
        reached.add(k);
        if (!focused.outline && !focused.shadow) noFocus.add(k);
        if (!focused.outline && !focused.shadow) styleOf.set(k, focused.style);
      }
      return {
        total: labels.length,
        unreached: labels.filter((_, k) => !reached.has(k)),
        noFocus: [...noFocus].map((k) => `${labels[k] ?? String(k)} {${styleOf.get(k) ?? ''}}`),
      };
    },

    async axeHere(page, label) {
      await waitIdle(page);
      const result = await new AxeBuilder({ page }).analyze();
      const impacts = result.violations.map((v) => `${v.impact ?? 'unknown'}:${v.id}`);
      console.log(`axe-page ${label} violations=${result.violations.length} ${JSON.stringify(impacts)}`);
      return result.violations
        .filter((v) => v.impact === 'serious' || v.impact === 'critical')
        .map((v) => ({ page: label, id: v.id, impact: v.impact, nodes: v.nodes.length, help: v.help }));
    },

    async anonymousPage(viewport) {
      const context = await browser.newContext({
        viewport: viewport ? { width: viewport.width, height: viewport.height } : { width: 1280, height: 800 },
        baseURL: opts.webOrigin,
        locale: 'en-IN',
      });
      contexts.push(context);
      track(context);
      return context.newPage();
    },

    async close() {
      for (const c of contexts) await c.close().catch(() => undefined);
      await browser.close().catch(() => undefined);
      web.kill('SIGTERM');
    },
  };

  return journey;
}

/** Staff billing routes (every directory under app/billing), with the ids the journey created. */
export async function STAFF_BILLING_ROUTES(j: Journey): Promise<string[]> {
  const accountId = await j.residentAccountId();
  const feePlanId = await j.feePlanId();
  return [
    '/app/billing',
    '/app/billing/series',
    '/app/billing/settings',
    '/app/billing/entities',
    '/app/billing/charge-heads',
    '/app/billing/fee-plans',
    `/app/billing/fee-plans/${feePlanId}`,
    '/app/billing/assignments',
    '/app/billing/opening-balances',
    '/app/billing/accounts',
    `/app/billing/accounts/${accountId}`,
    '/app/billing/invoices',
    '/app/billing/invoices/new',
    '/app/billing/invoices/bulk',
    '/app/billing/runs',
    `/app/billing/runs/${j.runId}`,
    `/app/billing/invoices/${j.invoiceId}`,
  ];
}

/** Consumer billing routes (every directory under app/my-billing), with the resident's ids. */
export async function CONSUMER_BILLING_ROUTES(j: Journey): Promise<string[]> {
  const accountId = await j.residentAccountId();
  return [
    '/app/my-billing',
    '/app/my-billing/invoices',
    `/app/my-billing/invoices/${j.invoiceId}`,
    `/app/my-billing/accounts/${accountId}`,
  ];
}
