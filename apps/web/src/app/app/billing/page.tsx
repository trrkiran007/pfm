'use client';

import Link from 'next/link';
import { BillingGate, type BillingCtx } from '../../../components/billing-ui';
import { Card } from '../../../components/ui';
import {
  canManageCatalogue,
  canOperateRuns,
  canReadBilling,
  canReadInvoices,
  canUseBilling,
} from '../../../lib/billing/access';
import { t } from '../../../lib/i18n';

/** The billing area: each section is shown to the roles that may use it (convenience; the server decides). */
export default function BillingHubPage() {
  return <BillingGate allowed={canUseBilling}>{(ctx) => <Hub ctx={ctx} />}</BillingGate>;
}

function Hub({ ctx }: { ctx: BillingCtx }) {
  const sections: Array<{ href: string; label: string; show: boolean }> = [
    { href: '/app/billing/entities', label: t('billing.hub.entities'), show: canReadBilling(ctx.roles) },
    { href: '/app/billing/series', label: t('billing.hub.series'), show: canReadBilling(ctx.roles) },
    { href: '/app/billing/settings', label: t('billing.hub.settings'), show: canReadBilling(ctx.roles) },
    { href: '/app/billing/charge-heads', label: t('billing.hub.chargeHeads'), show: canReadBilling(ctx.roles) },
    { href: '/app/billing/fee-plans', label: t('billing.hub.feePlans'), show: canReadBilling(ctx.roles) },
    { href: '/app/billing/assignments', label: t('billing.hub.assignments'), show: canReadBilling(ctx.roles) },
    { href: '/app/billing/runs', label: t('billing.hub.runs'), show: canReadInvoices(ctx.roles) },
    { href: '/app/billing/invoices', label: t('billing.hub.invoices'), show: canReadInvoices(ctx.roles) },
    { href: '/app/billing/accounts', label: t('billing.hub.accounts'), show: canReadInvoices(ctx.roles) },
    { href: '/app/billing/opening-balances', label: t('billing.hub.opening'), show: canOperateRuns(ctx.roles) },
  ];
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('billing.hub.title')}</h1>
      <Card title={t('billing.hub.title')}>
        <ul className="grid gap-2 sm:grid-cols-2">
          {sections
            .filter((s) => s.show)
            .map((s) => (
              <li key={s.href}>
                <Link className="underline" href={s.href}>
                  {s.label}
                </Link>
              </li>
            ))}
        </ul>
      </Card>
      {!canManageCatalogue(ctx.roles) && !canOperateRuns(ctx.roles) && (
        <p className="text-sm">{t('billing.hub.readOnly')}</p>
      )}
    </div>
  );
}
