'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { Button, Field, Notice } from '../../components/ui';
import { api, errorText } from '../../lib/api';
import { inviteTokenFrom } from '../../lib/notice-routes';
import { t } from '../../lib/i18n';
import { useSession } from '../../lib/session';

/** IAM-03: accept an invitation — the code goes to the invited mobile/email (proves possession, IAM-01). */
export default function InvitePage() {
  const router = useRouter();
  const session = useSession();
  const [token, setToken] = useState('');
  const [challenge, setChallenge] = useState<{ challengeId: string; maskedTarget: string } | null>(null);
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);

  // R32 m9, R67 (S-M3): the token is read only from the fragment (#token=), which is never sent to a server; a ?token= query is
  // ignored. Once read, the address is replaced by the bare path, so the token leaves the address bar and the history.
  useEffect(() => {
    const found = inviteTokenFrom({ hash: window.location.hash, search: window.location.search });
    setToken(found.token);
    if (found.strip) window.history.replaceState(null, '', window.location.pathname);
  }, []);

  async function sendCode() {
    setError(null);
    const { data, error: err } = await api.POST('/api/v1/invitations/otp', { body: { token } });
    if (data) setChallenge(data);
    else setError(errorText(err, t('common.error')));
  }

  async function accept(e: FormEvent) {
    e.preventDefault();
    if (!challenge) return;
    const { data, error: err } = await api.POST('/api/v1/invitations/accept', {
      body: {
        token,
        challengeId: challenge.challengeId,
        code,
        ...(name ? { displayName: name } : {}),
        ...(password ? { password } : {}),
        device: { platform: 'web', appVersion: '0.1.0' },
      },
    });
    if (!data) return setError(errorText(err, t('common.error')));
    await session.signedIn(data);
    router.replace('/app/properties');
  }

  return (
    <main className="mx-auto flex max-w-sm flex-col gap-6 px-4 py-12">
      <h1 className="text-2xl font-semibold">{t('invite.title')}</h1>
      {error && <Notice kind="error">{error}</Notice>}
      {!challenge ? (
        <Button onClick={sendCode} disabled={!token}>
          {t('invite.sendCode')}
        </Button>
      ) : (
        <form onSubmit={accept} className="flex flex-col gap-4">
          <Notice kind="info">{t('invite.codeSentTo', { target: challenge.maskedTarget })}</Notice>
          <Field
            label={t('signIn.enterCode')}
            inputMode="numeric"
            pattern="\d{6}"
            autoComplete="one-time-code"
            required
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
          <Field label={t('invite.name')} value={name} onChange={(e) => setName(e.target.value)} />
          <Field
            label={t('invite.password')}
            type="password"
            autoComplete="new-password"
            minLength={10}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <Button type="submit">{t('invite.accept')}</Button>
        </form>
      )}
    </main>
  );
}
