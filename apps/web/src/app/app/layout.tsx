'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, type ReactNode } from 'react';
import { canUseBilling, canUseConsumerBilling } from '../../lib/billing/access';
import { canUsePayments } from '../../lib/payments/access';
import { NotificationBell } from '../../components/communications-ui';
import { canReadComms } from '../../lib/communications';
import { t } from '../../lib/i18n';
import { SessionProvider, useSession } from '../../lib/session';
import { useActiveProperty } from '../../lib/use-property';

const STAFF_OF_AMENITIES = ['TENANT_ADMIN', 'PROPERTY_MANAGER', 'FRONT_DESK', 'ACCOUNTANT', 'AUDITOR'] as const;

/**
 * I5 slice 8 fix (architect m6): the app shell brings its own session provider (the root layout has none, so the public receipt
 * verification page runs without one).
 */
export default function AppLayout({ children }: { children: ReactNode }) {
  return (
    <SessionProvider>
      <AppShell>{children}</AppShell>
    </SessionProvider>
  );
}

/** Shell: context switcher (IAM-06, ORG-08) + navigation. The selected property scopes all screens. */
function AppShell({ children }: { children: ReactNode }) {
  const { status, me, contexts, switchTo, signOut } = useSession();
  const prop = useActiveProperty();
  const router = useRouter();
  const path = usePathname();
  useEffect(() => {
    if (status === 'signed-out') router.replace('/sign-in');
  }, [status, router]);
  if (status !== 'signed-in' || !me || !contexts)
    return (
      <main className="p-6" aria-busy="true">
        {t('common.loading')}
      </main>
    );

  const current = `${me.context.scope}|${me.context.tenantId ?? ''}|${me.context.propertyId ?? ''}`;
  const options = [
    ...(contexts.platformAdmin ? [{ value: 'platform||', label: t('context.platform') }] : []),
    ...contexts.contexts.flatMap((c) => [
      ...(c.tenantWide || c.properties.length > 1
        ? [{ value: `tenant|${c.tenant.id}|`, label: `${c.tenant.name} — ${t('context.allProperties')}` }]
        : []),
      ...c.properties.map((p) => ({ value: `tenant|${c.tenant.id}|${p.id}`, label: `${c.tenant.name} — ${p.name}` })),
    ]),
  ];
  const roles = new Set(me.grants.map((g) => g.role));
  const staffOfAmenities = STAFF_OF_AMENITIES.some((r) => roles.has(r));
  const nav =
    me.context.scope === 'platform'
      ? [{ href: '/app/platform', label: t('nav.platform') }]
      : [
          { href: '/app/properties', label: t('nav.properties') },
          ...(roles.has('TENANT_ADMIN') ||
          roles.has('PROPERTY_MANAGER') ||
          roles.has('AUDITOR') ||
          roles.has('ACCOUNTANT')
            ? [{ href: '/app/staff', label: t('nav.staff') }]
            : []),
          ...(roles.has('TENANT_ADMIN') || roles.has('PROPERTY_MANAGER') || roles.has('ACCOUNTANT')
            ? [{ href: '/app/settings', label: t('nav.settings') }]
            : []),
          ...(roles.has('TENANT_ADMIN') ||
          roles.has('PROPERTY_MANAGER') ||
          roles.has('ACCOUNTANT') ||
          roles.has('AUDITOR')
            ? [{ href: '/app/audit', label: t('nav.audit') }]
            : []),
          // I3 amenities and bookings: shown when the module is on for the active property (ORG-04); server enforces.
          ...(prop.enabled('amenities') && staffOfAmenities
            ? [{ href: '/app/amenities', label: t('nav.amenities') }]
            : []),
          ...(prop.enabled('booking') && staffOfAmenities ? [{ href: '/app/bookings', label: t('nav.bookings') }] : []),
          ...(prop.enabled('booking') && (roles.has('TENANT_ADMIN') || roles.has('PROPERTY_MANAGER'))
            ? [{ href: '/app/booking-settings', label: t('nav.bookingSettings') }]
            : []),
          ...(prop.enabled('amenities') && roles.has('CONSUMER') ? [{ href: '/app/book', label: t('nav.book') }] : []),
          ...(prop.enabled('booking') && roles.has('CONSUMER')
            ? [{ href: '/app/my-bookings', label: t('nav.myBookings') }]
            : []),
          // I4 billing: shown when the billing module is on (ORG-04) and the user holds a billing role; the server enforces.
          ...(prop.enabled('billing') && canUseBilling([...roles])
            ? [{ href: '/app/billing', label: t('nav.billing') }]
            : []),
          // I5 slice 8: payments, receipts and collections (billing module on, a payment role); the server enforces.
          ...(prop.enabled('billing') && canUsePayments([...roles])
            ? [{ href: '/app/payments', label: t('nav.payments') }]
            : []),
          // BR-ACC-02: a consumer's own dues, invoices and statement; the server decides every read.
          ...(prop.enabled('billing') && canUseConsumerBilling([...roles])
            ? [{ href: '/app/my-billing', label: t('nav.myBilling') }]
            : []),
          // I7 slice 9 (COM-01..COM-09, OQ-338): staff communications and the consumer's announcements and preferences when the
          // communications module is on for the active property (ORG-04); the server enforces every read.
          ...(prop.enabled('communications') && canReadComms([...roles])
            ? [{ href: '/app/communications', label: t('nav.communications') }]
            : []),
          ...(prop.enabled('communications') && roles.has('CONSUMER')
            ? [{ href: '/app/my-announcements', label: t('nav.myAnnouncements') }]
            : []),
          ...(me.context.propertyId
            ? [{ href: '/app/notification-preferences', label: t('nav.notificationPreferences') }]
            : []),
        ];

  return (
    <div className="flex min-h-screen flex-col">
      <header className="flex flex-wrap items-center gap-3 border-b border-slate-200 px-4 py-3 dark:border-slate-800">
        <span className="font-semibold text-teal-800 dark:text-teal-300">{t('app.name')}</span>
        <label className="flex items-center gap-2 text-sm">
          <span className="sr-only">{t('nav.switch')}</span>
          <select
            className="max-w-[16rem] rounded-md border border-slate-300 px-2 py-1 dark:border-slate-700 dark:bg-slate-900"
            value={options.some((o) => o.value === current) ? current : ''}
            onChange={async (e) => {
              const [scope, tenantId, propertyId] = e.target.value.split('|');
              await switchTo(
                scope === 'platform'
                  ? { scope: 'platform' }
                  : { tenantId: tenantId as string, propertyId: propertyId || null },
              );
              router.push(scope === 'platform' ? '/app/platform' : '/app/properties');
            }}
          >
            {!options.some((o) => o.value === current) && <option value="">{t('context.title')}</option>}
            {options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <nav aria-label="Main" className="flex flex-wrap gap-1">
          {nav.map((n) => (
            <Link
              key={n.href}
              href={n.href}
              aria-current={path === n.href ? 'page' : undefined}
              className={`rounded-md px-3 py-1 text-sm ${path === n.href ? 'bg-teal-50 font-medium text-teal-900 dark:bg-teal-950 dark:text-teal-100' : 'hover:bg-slate-100 dark:hover:bg-slate-800'}`}
            >
              {n.label}
            </Link>
          ))}
        </nav>
        {me.context.scope !== 'platform' && <NotificationBell />}
        <span className="ml-auto truncate text-sm text-slate-600 dark:text-slate-400">
          {me.user.displayName ?? me.user.email ?? me.user.mobile}
        </span>
        <button className="text-sm underline" onClick={() => void signOut().then(() => router.replace('/sign-in'))}>
          {t('common.signOut')}
        </button>
      </header>
      <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-6">{children}</main>
    </div>
  );
}
