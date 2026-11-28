'use client';

import { useEffect, useState } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { api } from '../api';
import { useAccountLabels } from '../billing/labels';
import { readAllPages } from '../paging';
import { t } from '../i18n';

export type BillableAccount = ResponseOf<'/api/v1/properties/{propertyId}/accounts', 'get'>['items'][number];

/**
 * I5 slice 8: the property's billable accounts with their display labels (unit code or member name), every page read (m7). A
 * payment names its account by id only; the label is looked up here (ids are never shown alone).
 */
export function useAccounts(propertyId: string) {
  const { ofAccount } = useAccountLabels(propertyId);
  const [accounts, setAccounts] = useState<BillableAccount[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    let cancelled = false;
    void readAllPages((cursor) =>
      api.GET('/api/v1/properties/{propertyId}/accounts', {
        params: { path: { propertyId }, query: { limit: 200, ...(cursor ? { cursor } : {}) } },
      }),
    ).then((r) => {
      if (cancelled) return;
      if (r.ok) setAccounts(r.items);
      else setError(r.error);
    });
    return () => {
      cancelled = true;
    };
  }, [propertyId]);
  const labelOf = (accountId: string) => {
    const a = accounts?.find((x) => x.id === accountId);
    return a ? ofAccount(a) : t('payments.account');
  };
  return { accounts, error, labelOf, ofAccount };
}
