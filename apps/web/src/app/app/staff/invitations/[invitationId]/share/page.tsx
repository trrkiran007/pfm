'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { ReadStates, useLatestRead } from '../../../../../../components/communications-ui';
import { Button, Card, Notice } from '../../../../../../components/ui';
import { api } from '../../../../../../lib/api';
import { canShareInvitations, type Role } from '../../../../../../lib/communications';
import { t } from '../../../../../../lib/i18n';
import { apiMessage } from '../../../../../../lib/messages';
import { useSession } from '../../../../../../lib/session';

/**
 * IAM-03 / R34 / OQ-396 (I7 slice 9): a mobile invitation nothing could send is shared in person. Issuing a fresh link replaces
 * the previous one; the link is shown once on this screen (never stored, never logged) and carries the token in the fragment
 * (R32 m9). The version sent is the one the list showed; a stale one is the server's 409.
 */
export default function ShareInvitationPage() {
  const { invitationId } = useParams<{ invitationId: string }>();
  const { me } = useSession();
  const roles = (me?.grants ?? []).map((g) => g.role as Role);
  const read = useLatestRead(async () => {
    for (let cursor: string | undefined, i = 0; i < 20; i += 1) {
      const r = await api.GET('/api/v1/tenant/invitations', {
        params: { query: { status: 'pending', limit: 100, ...(cursor ? { cursor } : {}) } },
      });
      if (!r.data) return { error: r.error };
      const hit = r.data.items.find((x) => x.id === invitationId);
      if (hit) return { data: hit };
      if (!r.data.pageInfo.nextCursor) break;
      cursor = r.data.pageInfo.nextCursor;
    }
    return { error: { error: { code: 'NOT_FOUND' } } };
  }, [invitationId]);
  const [link, setLink] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inv = read.data;

  async function share() {
    if (!inv?.version) return;
    setError(null);
    setBusy(true);
    const { data, error: err } = await api.POST('/api/v1/tenant/invitations/{invitationId}/share', {
      params: { path: { invitationId } },
      body: { version: inv.version },
    });
    setBusy(false);
    if (!data) return setError(apiMessage(err));
    setLink(`${window.location.origin}/invite#token=${encodeURIComponent(data.token)}`);
  }

  if (!canShareInvitations(roles)) return <Notice kind="error">{t('errors.FORBIDDEN')}</Notice>;
  return (
    <div className="flex flex-col gap-6">
      <p className="text-sm">
        <Link className="underline" href="/app/staff">
          {t('comms.share.back')}
        </Link>
      </p>
      <h1 className="text-2xl font-semibold">{t('comms.share.title')}</h1>
      {error && <Notice kind="error">{error}</Notice>}
      <ReadStates state={read.state} error={read.error} onReload={read.reload}>
        {inv && (
          <Card title={t('comms.share.invitation', { target: inv.target })}>
            <div className="flex flex-col gap-3 text-sm">
              {inv.delivery !== 'awaiting_in_person' ? (
                <p>{t('comms.share.notNeeded')}</p>
              ) : link ? (
                <>
                  <Notice kind="info">{t('comms.share.once')}</Notice>
                  <label className="flex flex-col gap-1">
                    <span className="font-medium">{t('comms.share.link')}</span>
                    <input
                      readOnly
                      className="rounded-md border border-slate-300 px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-900"
                      value={link}
                      onFocus={(e) => e.target.select()}
                    />
                  </label>
                </>
              ) : (
                <>
                  <p>{t('comms.share.help')}</p>
                  <div>
                    <Button disabled={busy} onClick={() => void share()}>
                      {t('comms.share.issue')}
                    </Button>
                  </div>
                </>
              )}
            </div>
          </Card>
        )}
      </ReadStates>
    </div>
  );
}
