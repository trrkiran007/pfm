'use client';

import type { ResponseOf } from '@propsquare/contracts/client';
import { t } from '../lib/i18n';
import { defaulterNotice, formatSignedMinor } from '../lib/bookings/paid';
import { formatMinor } from '../lib/money';
import { Notice } from './ui';

export type Quote = ResponseOf<'/api/v1/properties/{propertyId}/bookings/quote', 'post'>;

/**
 * BKG-02: the price breakdown, the house rules and the cancellation tiers the booker accepts (the server's terms). I6 slice 10
 * (BKG-02, OQ-208, OQ-213, BR-BKG-06): every amount is the server's quote: the fee, its tax and the deposit lines, the round-off
 * when the property rounds, the total; a consumer quote also shows the usable account credit, and while the amenity blocks
 * defaulters the account's status (days only). Nothing is computed here (API-04).
 */
export function QuoteSummary({ quote }: { quote: Quote }) {
  const blocked = defaulterNotice(quote);
  const roundOff = String(quote.roundOff ?? '0');
  return (
    <>
      <dl className="grid gap-2 text-sm sm:grid-cols-2">
        {quote.lines.map((l) => (
          <div key={l.code} className="contents">
            <dt className="font-medium">
              {t(`quote.${l.code}`)}
              {l.code === 'tax' && quote.charge && quote.charge.taxRateBp > 0 && (
                <span className="font-normal"> {t('quote.taxRate', { rate: rateText(quote.charge.taxRateBp) })}</span>
              )}
            </dt>
            <dd>{formatMinor(l.amount, quote.currency)}</dd>
          </div>
        ))}
        {(roundOff !== '0' || quote.charge?.roundOffEnabled) && (
          <>
            <dt className="font-medium">{t('quote.roundOff')}</dt>
            <dd>{formatSignedMinor(roundOff, quote.currency)}</dd>
          </>
        )}
        <dt className="font-semibold">{t('quote.total')}</dt>
        <dd className="font-semibold">{formatMinor(quote.total, quote.currency)}</dd>
        {quote.credit && (
          <>
            <dt className="font-medium">{t('quote.credit')}</dt>
            <dd>{formatMinor(quote.credit.usable, quote.currency)}</dd>
          </>
        )}
      </dl>
      {quote.requiresPayment && String(quote.deposit) !== '0' && (
        <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">{t('quote.depositNote')}</p>
      )}
      {quote.convenienceFees && quote.convenienceFees.methods.length > 0 && (
        <div className="mt-3 text-sm">
          <h3 className="font-medium">{t('quote.convenienceFees')}</h3>
          <ul className="list-disc pl-5">
            {quote.convenienceFees.methods.map((m) => (
              <li key={m.method}>
                {t('quote.convenienceFeeLine', {
                  method: t(`quote.method.${m.method}`),
                  fee: formatMinor(m.convenienceFee, quote.currency),
                  payable: formatMinor(m.amountPayable, quote.currency),
                })}
              </li>
            ))}
          </ul>
        </div>
      )}
      {blocked && (
        <div className="mt-3">
          <Notice kind="error">
            {blocked.kind === 'overdue'
              ? t('quote.defaulterBlocked', { days: blocked.days })
              : t('quote.defaulterUnavailable')}
          </Notice>
        </div>
      )}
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
        {quote.requiresPayment && <p className="mt-1 text-sm">{t('book.refundAsCredit')}</p>}
      </div>
    </>
  );
}

/** A rate in basis points as a percentage with at most two decimals (1800 -> 18, 1250 -> 12.5): display only. */
function rateText(bp: number): string {
  const whole = Math.trunc(bp / 100);
  const frac = String(bp % 100)
    .padStart(2, '0')
    .replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : String(whole);
}
