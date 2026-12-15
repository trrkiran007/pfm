'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { ReadStates, useLatestRead } from '../../../../../../components/communications-ui';
import { Button, Card, Notice } from '../../../../../../components/ui';
import { api } from '../../../../../../lib/api';
import { canShareInvitations, invitationDeliveryKey, shareStep, type Role } from '../../../../../../lib/communications';
import { t } from '../../../../../../lib/i18n';
import { apiMessage } from '../../../../../../lib/messages';
import { useSession } from '../../../../../../lib/session';

/**
 * IAM-03 / R34 / OQ-396 (I7 slice 9): a mobile invitation nothing could send is shared in person. Issuing a fresh link replaces
 * the previous one; the link is shown once on this screen (never stored, never logged) and carries the token in the fragment
 * (R32 m9). The version sent is the one read; a stale one is the server's 409. R64 m4: the invitation is read by its id. R61: an
 * invitation already shared in person is re-issued only after a confirmation (the new link kills the one handed over).
 */
export default function ShareInvitationPage() {
  const { invitationId } = useParams<{ invitationId: string }>();
  const { me } = useSession();
  const roles = (me?.grants ?? []).map((g) => g.role as Role);
  const read = useLatestRead(
    () => api.GET('/api/v1/tenant/invitations/{invitationId}', { params: { path: { invitationId } } }),
    [invitationId],
  );
  const [link, setLink] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const inv = read.data;
  const step = shareStep(inv?.status === 'pending' ? inv.delivery : undefined, confirmed);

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
    setConfirmed(false);
    // The server recorded the share (delivery shared_in_person) and bumped the version; read it again for the next action.
    read.reload();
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
              <p>
                <span className="font-medium">
                  {t(invitationDeliveryKey(inv.status === 'pending' ? inv.delivery : undefined))}
                </span>
              </p>
              {link && (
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
              )}
              {!link && step === 'none' && <p>{t('comms.share.notNeeded')}</p>}
              {!link && step === 'issue' && (
                <>
                  <p>{inv.delivery === 'shared_in_person' ? t('comms.share.reissueWarning') : t('comms.share.help')}</p>
                  <div className="flex flex-wrap gap-2">
                    <Button disabled={busy} onClick={() => void share()}>
                      {inv.delivery === 'shared_in_person' ? t('comms.share.reissueConfirm') : t('comms.share.issue')}
                    </Button>
                    {confirmed && (
                      <Button variant="secondary" disabled={busy} onClick={() => setConfirmed(false)}>
                        {t('comms.share.reissueCancel')}
                      </Button>
                    )}
                  </div>
                </>
              )}
              {!link && step === 'confirm' && (
                <>
                  <p>{t('comms.share.sharedHelp')}</p>
                  <div>
                    <Button variant="secondary" onClick={() => setConfirmed(true)}>
                      {t('comms.share.reissue')}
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
