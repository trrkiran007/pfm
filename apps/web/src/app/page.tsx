'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { t } from '../lib/i18n';
import { useSession } from '../lib/session';

export default function Home() {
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
