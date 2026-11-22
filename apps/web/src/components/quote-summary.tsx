'use client';

import type { ResponseOf } from '@propsquare/contracts/client';
import { t } from '../lib/i18n';
import { formatMinor } from '../lib/money';
import { Notice } from './ui';

export type Quote = ResponseOf<'/api/v1/properties/{propertyId}/bookings/quote', 'post'>;

/** BKG-02: the price breakdown, the house rules and the cancellation tiers the booker accepts (the server's terms). */
export function QuoteSummary({ quote }: { quote: Quote }) {
  return (
    <>
      <dl className="grid gap-2 text-sm sm:grid-cols-2">
        {quote.lines.map((l) => (
          <div key={l.code} className="contents">
            <dt className="font-medium">{t(`quote.${l.code}`)}</dt>
            <dd>{formatMinor(l.amount, quote.currency)}</dd>
          </div>
        ))}
        <dt className="font-semibold">{t('quote.total')}</dt>
        <dd className="font-semibold">{formatMinor(quote.total, quote.currency)}</dd>
      </dl>
      {quote.requiresPayment && <Notice kind="info">{t('book.paidNotAvailable')}</Notice>}
      {quote.rulesText && (
        <div className="mt-4">
          <h3 className="font-medium">{t('book.rules')}</h3>
          <p className="whitespace-pre-line text-sm">{quote.rulesText}</p>
        </div>
      )}
      <div className="mt-4">
        <h3 className="font-medium">{t('book.cancellation')}</h3>
        <ul className="list-disc pl-5 text-sm">
          {quote.cancellationPolicy.map((tier, i) => (
            <li key={i}>{t('book.tier', { hours: tier.hoursBefore, percent: tier.refundPercent })}</li>
          ))}
        </ul>
      </div>
    </>
  );
}
