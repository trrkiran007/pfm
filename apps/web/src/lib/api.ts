'use client';

import { createPropSquareClient } from '@propsquare/contracts/client';
import { API_BASE, WEB_CLIENT_VERSION } from './client-info';

const BASE = API_BASE;
const REFRESH_KEY = 'propsquare.refresh';

/**
 * API-02 / ADR-0013: the access token lives only in memory; the rotating refresh token is kept in
 * this origin's storage. Every call goes through the generated client (API-01, API-03).
 */
let accessToken: string | null = null;
let refreshing: Promise<boolean> | null = null;

export const tokenStore = {
  get access() {
    return accessToken;
  },
  setTokens(access: string | null, refresh?: string | null) {
    accessToken = access;
    try {
      if (refresh === null) localStorage.removeItem(REFRESH_KEY);
      else if (refresh) localStorage.setItem(REFRESH_KEY, refresh);
    } catch {
      /* storage unavailable: session lasts for this tab only */
    }
  },
  refreshToken(): string | null {
    try {
      return localStorage.getItem(REFRESH_KEY);
    } catch {
      return null;
    }
  },
};

export const api = createPropSquareClient({
  baseUrl: BASE,
  clientVersion: WEB_CLIENT_VERSION,
  clientPlatform: 'web',
  getAccessToken: () => accessToken ?? undefined,
});

/**
 * Refresh once at a time across ALL tabs (I1 review M10): a Web Lock serialises refreshes and the
 * stored token is re-read inside the lock, so two tabs never replay the same refresh token (which
 * the server treats as reuse and answers by revoking the session, ADR-0013).
 */
export async function refreshSession(): Promise<boolean> {
  refreshing ??= withRefreshLock(async () => {
    const rt = tokenStore.refreshToken();
    if (!rt) return false;
    const { data } = await api.POST('/api/v1/auth/refresh', { body: { refreshToken: rt } });
    if (!data) {
      // Another tab may have rotated it between our read and the call: retry once with the new value.
      const latest = tokenStore.refreshToken();
      if (latest && latest !== rt) {
        const again = await api.POST('/api/v1/auth/refresh', { body: { refreshToken: latest } });
        if (again.data) {
          tokenStore.setTokens(again.data.accessToken, again.data.refreshToken);
          return true;
        }
      }
      tokenStore.setTokens(null, null);
      return false;
    }
    tokenStore.setTokens(data.accessToken, data.refreshToken);
    return true;
  }).finally(() => {
    refreshing = null;
  });
  return refreshing;
}

function withRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManager }).locks : undefined;
  return locks ? (locks.request('propsquare-refresh', fn) as Promise<T>) : fn();
}

api.use({
  async onResponse({ request, response }) {
    // Retry only idempotent reads; writes surface the 401 so the user can sign in again.
    if (response.status !== 401 || request.method !== 'GET' || request.url.includes('/auth/')) return response;
    if (!(await refreshSession())) return response;
    const retry = request.clone();
    retry.headers.set('authorization', `Bearer ${accessToken ?? ''}`);
    return fetch(retry);
  },
});

export type ApiError = { error?: { code?: string; message?: string; details?: Array<Record<string, unknown>> } };

export function errorText(e: unknown, fallback: string): string {
  const err = (e as ApiError | undefined)?.error;
  if (!err) return fallback;
  const fields = (err.details ?? [])
    .map((d) => (d.field ? `${String(d.field)}: ${String(d.message ?? '')}` : ''))
    .filter(Boolean);
  return [err.message ?? fallback, ...fields].join(' — ');
}
