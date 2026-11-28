import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * I5 slice 8 fix (architect m6; RCT-08, OQ-160, ADR-0008 B2): the public receipt verification page lives in a route group with
 * no session provider, so opening it refreshes no session and makes no token request. The root layout carries no provider;
 * every signed-in area (the home redirect, sign-in, invitations and the app shell) brings its own.
 */
const APP = join(__dirname, '..', '..', 'app');
const read = (...parts: string[]) => readFileSync(join(APP, ...parts), 'utf8');
const SESSION = /SessionProvider|Providers\b|lib\/session|from '\.\/providers'/;

describe('RCT-08 / OQ-160 the public verification page has no session provider', () => {
  it('OQ-160: the page is in the (public) route group (same URL); the old folder is gone', () => {
    expect(existsSync(join(APP, '(public)', 'verify', 'receipts', 'page.tsx'))).toBe(true);
    expect(existsSync(join(APP, 'verify'))).toBe(false);
  });

  it('OQ-160: neither the root layout, a (public) layout nor the page names the session or the signed-in API client', () => {
    expect(read('layout.tsx')).not.toMatch(SESSION);
    if (existsSync(join(APP, '(public)', 'layout.tsx'))) expect(read('(public)', 'layout.tsx')).not.toMatch(SESSION);
    const page = read('(public)', 'verify', 'receipts', 'page.tsx');
    expect(page).not.toMatch(SESSION);
    expect(page).not.toMatch(/lib\/api'/);
    expect(page).toMatch(/lib\/public-api'/);
  });

  it('IAM-05: every signed-in area still has the session: the home page, sign-in, invitations and the app shell', () => {
    for (const file of [['page.tsx'], ['sign-in', 'layout.tsx'], ['invite', 'layout.tsx'], ['app', 'layout.tsx']])
      expect(read(...file), file.join('/')).toMatch(/SessionProvider/);
  });
});
