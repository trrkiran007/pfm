'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { t } from '../lib/i18n';
import { SessionProvider, useSession } from '../lib/session';

/** I5 slice 8 fix (architect m6): the home redirect brings its own session provider (the root layout has none). */
export default function Home() {
  return (
    <SessionProvider>
      <HomeRedirect />
    </SessionProvider>
  );
}

function HomeRedirect() {
  const { status } = useSession();
  const router = useRouter();
  useEffect(() => {
    if (status === 'signed-in') router.replace('/app/properties');
    if (status === 'signed-out') router.replace('/sign-in');
  }, [status, router]);
  return (
    <main className="p-6" aria-busy="true">
      {t('common.loading')}
    </main>
  );
}
