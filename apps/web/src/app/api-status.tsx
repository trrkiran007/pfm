'use client';

import { createPropSquareClient } from '@propsquare/contracts/client';
import { useEffect, useState } from 'react';

type State = { kind: 'loading' } | { kind: 'ok'; version: string } | { kind: 'error' };

const client = createPropSquareClient({
  baseUrl: process.env.NEXT_PUBLIC_API_BASE_URL ?? 'http://localhost:3000',
  clientVersion: '0.1.0',
  clientPlatform: 'web',
});

/** Calls the API only through the generated client (API-01, API-03). */
export function ApiStatus() {
  const [state, setState] = useState<State>({ kind: 'loading' });

  useEffect(() => {
    let cancelled = false;
    client
      .GET('/api/v1/health')
      .then(({ data }) => {
        if (!cancelled) setState(data ? { kind: 'ok', version: data.version } : { kind: 'error' });
      })
      .catch(() => !cancelled && setState({ kind: 'error' }));
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <p
      role="status"
      aria-live="polite"
      className="rounded-md border border-slate-200 px-4 py-3 text-sm dark:border-slate-800"
    >
      {state.kind === 'loading' && 'Checking API…'}
      {state.kind === 'ok' && `API reachable (version ${state.version})`}
      {state.kind === 'error' && 'API unreachable'}
    </p>
  );
}
