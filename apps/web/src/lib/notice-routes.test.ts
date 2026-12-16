import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { inviteTokenFrom, noticeRedirect, NOTICE_ROUTES } from './notice-routes';

/**
 * R33 (M4, I7 slice 5 fix pass): every notice link the server builds (/me/... and /staff/..., ADR-0008: by UUID) lands on a real
 * page: a thin route redirects it to the existing /app page. The notice paths are read from the domain source as text (clients
 * never import the domain, API-04), so a new LINKS or STAFF_LINKS entry without a route fails here.
 */
const APP = resolve(__dirname, '../app');
const ID = '01936f00-0000-7000-8000-0000000000e1';

/** The page file a path resolves to under src/app (a `[x]` folder matches any segment; route groups are transparent). */
function pageFor(path: string): string | null {
  const walk = (dir: string, segs: readonly string[]): string | null => {
    if (segs.length === 0) return existsSync(join(dir, 'page.tsx')) ? join(dir, 'page.tsx') : null;
    const entries = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
    for (const e of entries) {
      const group = /^\(.+\)$/.test(e.name);
      if (group) {
        const hit = walk(join(dir, e.name), segs);
        if (hit) return hit;
      } else if (e.name === segs[0] || /^\[[^.\]]+\]$/.test(e.name)) {
        const hit = walk(join(dir, e.name), segs.slice(1));
        if (hit) return hit;
      }
    }
    return null;
  };
  return walk(APP, path.replace(/^\/+/, '').split('?')[0]!.split('/').filter(Boolean));
}

function domainPaths(): string[] {
  const src = readFileSync(
    resolve(__dirname, '../../../../packages/domain/communications/src/notice-values.ts'),
    'utf8',
  );
  return [...src.matchAll(/\['\w+', '[\w.]+', '((?:me|staff)\/[\w-]+)'\]/g)].map((m) => m[1]!);
}

describe('R33 (M4) the notice links resolve to real pages', () => {
  it('R33: every LINKS and STAFF_LINKS path of the domain has a redirect route', () => {
    const paths = domainPaths();
    // A15 (R50 B1): the announcement link (I7 slice 7) is the tenth path.
    expect(paths.length).toBe(10);
    expect([...paths].sort()).toEqual(Object.keys(NOTICE_ROUTES).sort());
  });

  it.each(Object.keys(NOTICE_ROUTES))('R33: /%s/{id} is a page that redirects to an existing /app page', (path) => {
    expect(pageFor(`/${path}/${ID}`), `route /${path}/[id]`).not.toBeNull();
    const target = noticeRedirect(path, ID);
    // A15 (I7 slice 9, OQ-430 / OQ-445): the announcement link has its own page now; every link lands on an /app/ page.
    expect(target.startsWith('/app/'), target).toBe(true);
    expect(pageFor(target), `target ${target}`).not.toBeNull();
  });

  // A15 (I7 slice 9, OQ-430 / OQ-445): the interim landing on the app home (R50 B1) is replaced by the consumer page.
  it('COM-04 / OQ-430: /me/announcements/{id} lands on the consumer announcement page of that id', () => {
    expect(noticeRedirect('me/announcements', ID)).toBe(`/app/my-announcements/${ID}`);
    expect(pageFor(`/me/announcements/${ID}`)).not.toBeNull();
    expect(pageFor(`/app/my-announcements/${ID}`)).not.toBeNull();
  });

  it('ADR-0008: only a UUID is carried; anything else lands on the app home', () => {
    expect(noticeRedirect('me/invoices', '2026-27/000007')).toBe('/app');
    expect(noticeRedirect('nowhere', ID)).toBe('/app');
  });
});

describe('R32 m9 the invitation token travels in the fragment', () => {
  // A15 (R67 / S-M3): a legacy ?token= link is no longer accepted (it was R32 m9's transition); the address is always replaced by
  // the bare path once the fragment is read, so the token leaves the address bar and the history.
  it('m9 / R67 S-M3: only #token= is read; a ?token= query is ignored and the address is always to be stripped', () => {
    expect(inviteTokenFrom({ hash: '#token=Abc_123-x', search: '' })).toEqual({ token: 'Abc_123-x', strip: true });
    expect(inviteTokenFrom({ hash: '', search: '?token=Legacy_1' })).toEqual({ token: '', strip: true });
    expect(inviteTokenFrom({ hash: '#token=Frag', search: '?token=Old' })).toEqual({ token: 'Frag', strip: true });
    expect(inviteTokenFrom({ hash: '', search: '' })).toEqual({ token: '', strip: false });
  });

  it('m9 / R67 S-M3: the invite page uses it and replaces the address with the bare path (no query, no fragment)', () => {
    const page = readFileSync(join(APP, 'invite/page.tsx'), 'utf8');
    expect(page).toContain('inviteTokenFrom(');
    expect(page).toContain("history.replaceState(null, '', window.location.pathname)");
    expect(page).not.toContain('window.location.pathname + window.location.hash');
  });
});
