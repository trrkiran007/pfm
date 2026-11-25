import { useEffect, useState } from 'react';
import { api } from '../api';
import { t } from '../i18n';

/** Display labels for billable accounts: the unit code or the member name, looked up once per screen (ids are never shown alone). */
export function useAccountLabels(propertyId: string) {
  const [units, setUnits] = useState<Record<string, string>>({});
  const [members, setMembers] = useState<Record<string, string>>({});
  useEffect(() => {
    void api
      .GET('/api/v1/properties/{propertyId}/units', { params: { path: { propertyId }, query: { limit: 200 } } })
      .then(({ data }) => data && setUnits(Object.fromEntries(data.items.map((u) => [u.id, u.code]))));
    void api
      .GET('/api/v1/properties/{propertyId}/members', { params: { path: { propertyId }, query: { limit: 200 } } })
      .then(({ data }) => data && setMembers(Object.fromEntries(data.items.map((m) => [m.id, m.name]))));
  }, [propertyId]);
  const ofAccount = (a: { unitId: string | null; memberId: string | null }) => {
    if (a.unitId) return `${t('billing.account.unit')} ${units[a.unitId] ?? ''}`.trim();
    if (a.memberId) return members[a.memberId] ?? t('billing.account.member');
    return t('billing.none');
  };
  return { ofAccount };
}
