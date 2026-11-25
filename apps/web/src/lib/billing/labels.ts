import { useEffect, useState } from 'react';
import { api } from '../api';
import { t } from '../i18n';
import { readAllPages } from '../paging';

/**
 * Display labels for billable accounts: the unit code or the member name, looked up once per screen (ids are never shown
 * alone). m7: every page is read, so a property with more than 200 units or members gets a label for each. A failed
 * lookup leaves its labels empty; the screen's own list reports its error.
 */
export function useAccountLabels(propertyId: string) {
  const [units, setUnits] = useState<Record<string, string>>({});
  const [members, setMembers] = useState<Record<string, string>>({});
  useEffect(() => {
    void readAllPages((cursor) =>
      api.GET('/api/v1/properties/{propertyId}/units', {
        params: { path: { propertyId }, query: { limit: 200, ...(cursor ? { cursor } : {}) } },
      }),
    ).then((r) => r.ok && setUnits(Object.fromEntries(r.items.map((u) => [u.id, u.code]))));
    void readAllPages((cursor) =>
      api.GET('/api/v1/properties/{propertyId}/members', {
        params: { path: { propertyId }, query: { limit: 200, ...(cursor ? { cursor } : {}) } },
      }),
    ).then((r) => r.ok && setMembers(Object.fromEntries(r.items.map((m) => [m.id, m.name]))));
  }, [propertyId]);
  const ofAccount = (a: { unitId: string | null; memberId: string | null }) => {
    if (a.unitId) return `${t('billing.account.unit')} ${units[a.unitId] ?? ''}`.trim();
    if (a.memberId) return members[a.memberId] ?? t('billing.account.member');
    return t('billing.none');
  };
  return { ofAccount };
}
