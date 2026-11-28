'use client';

import Link from 'next/link';
import { BillingGate, type BillingCtx } from '../../../components/billing-ui';
import { PageStates } from '../../../components/payments-ui';
import { Card } from '../../../components/ui';
import {
  canDecidePayments,
  canReadCollections,
  canReadDocumentTemplate,
  canReadPaymentSettings,
  canReadPayments,
  canReadReceipts,
  canRecordPayments,
  canUsePayments,
} from '../../../lib/payments/access';
import { t } from '../../../lib/i18n';
import { listState } from '../../../lib/payments/view-state';

/** I5 slice 8: the payments area. Each section is shown to the roles that may use it (convenience; the server decides). */
export default function PaymentsHubPage() {
  return <BillingGate allowed={canUsePayments}>{(ctx) => <Hub ctx={ctx} />}</BillingGate>;
}

function Hub({ ctx }: { ctx: BillingCtx }) {
  const r = ctx.roles;
  const sections = [
    { href: '/app/payments/record', label: t('payments.hub.record'), show: canRecordPayments(r) },
    { href: '/app/payments/all', label: t('payments.hub.list'), show: canReadPayments(r) },
    { href: '/app/payments/approvals', label: t('payments.hub.approvals'), show: canReadPayments(r) },
    { href: '/app/payments/cheques', label: t('payments.hub.cheques'), show: canReadPayments(r) },
    { href: '/app/payments/reversals', label: t('payments.hub.reversals'), show: canReadPayments(r) },
    { href: '/app/payments/receipts', label: t('payments.hub.receipts'), show: canReadReceipts(r) },
    { href: '/app/payments/collections', label: t('payments.hub.collections'), show: canReadCollections(r) },
    // I5 slice 9 (PAY-11, flag pay.settlement_import): the screen says when the feature is not enabled.
    { href: '/app/payments/settlements', label: t('payments.hub.settlements'), show: canReadPayments(r) },
    { href: '/app/payments/settings', label: t('payments.hub.settings'), show: canReadPaymentSettings(r) },
    { href: '/app/payments/template', label: t('payments.hub.template'), show: canReadDocumentTemplate(r) },
  ].filter((s) => s.show);
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('payments.hub.title')}</h1>
      <Card title={t('payments.hub.title')}>
        <PageStates state={listState(sections, null)} error={null} empty={t('billing.noAccess')} />
        <ul className="grid gap-2 sm:grid-cols-2">
          {sections.map((s) => (
            <li key={s.href}>
              <Link className="underline" href={s.href}>
                {s.label}
              </Link>
            </li>
          ))}
        </ul>
      </Card>
      {!canDecidePayments(r) && canReadPayments(r) && <p className="text-sm">{t('payments.hub.readOnly')}</p>}
    </div>
  );
}
