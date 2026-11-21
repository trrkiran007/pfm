'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { api, refreshSession, tokenStore } from './api';

type Me = ResponseOf<'/api/v1/me', 'get'>;
type Contexts = ResponseOf<'/api/v1/me/contexts', 'get'>;

interface SessionState {
  readonly status: 'loading' | 'signed-out' | 'signed-in';
  readonly me: Me | null;
  readonly contexts: Contexts | null;
  signedIn(tokens: { accessToken: string; refreshToken: string }): Promise<void>;
  switchTo(target: { tenantId?: string; propertyId?: string | null; scope?: 'tenant' | 'platform' }): Promise<boolean>;
  signOut(): Promise<void>;
  reload(): Promise<void>;
}

const Ctx = createContext<SessionState | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<SessionState['status']>('loading');
  const [me, setMe] = useState<Me | null>(null);
  const [contexts, setContexts] = useState<Contexts | null>(null);

  const reload = useCallback(async () => {
    const [m, c] = await Promise.all([api.GET('/api/v1/me'), api.GET('/api/v1/me/contexts')]);
    if (m.data && c.data) {
      setMe(m.data);
      setContexts(c.data);
      setStatus('signed-in');
    } else {
      setStatus('signed-out');
    }
  }, []);

  useEffect(() => {
    void (async () => ((await refreshSession()) ? reload() : setStatus('signed-out')))();
  }, [reload]);

  const value = useMemo<SessionState>(
    () => ({
      status,
      me,
      contexts,
      reload,
      async signedIn(tokens) {
        tokenStore.setTokens(tokens.accessToken, tokens.refreshToken);
        await reload();
      },
      async switchTo(target) {
        const { data } = await api.POST('/api/v1/auth/context', {
          body: {
            scope: target.scope ?? 'tenant',
            tenantId: target.tenantId ?? null,
            propertyId: target.propertyId ?? null,
          },
        });
        if (!data) return false;
        tokenStore.setTokens(data.accessToken);
        await reload();
        return true;
      },
      async signOut() {
        await api.POST('/api/v1/auth/logout').catch(() => undefined);
        tokenStore.setTokens(null, null);
        setMe(null);
        setContexts(null);
        setStatus('signed-out');
      },
    }),
    [status, me, contexts, reload],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession(): SessionState {
  const s = useContext(Ctx);
  if (!s) throw new Error('useSession outside SessionProvider');
  return s;
}
