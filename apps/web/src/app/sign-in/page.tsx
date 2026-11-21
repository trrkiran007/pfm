'use client';

import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { Button, Field, Notice } from '../../components/ui';
import { api, errorText } from '../../lib/api';
import { t } from '../../lib/i18n';
import { useSession } from '../../lib/session';

const device = {
  platform: 'web' as const,
  appVersion: '0.1.0',
  name: typeof navigator !== 'undefined' ? navigator.userAgent.slice(0, 60) : 'web',
};

/** IAM-01: email + password, or mobile/email + one-time code. */
export default function SignInPage() {
  const router = useRouter();
  const session = useSession();
  const [mode, setMode] = useState<'password' | 'code'>('password');
  const [email, setEmail] = useState('');
  const [mobile, setMobile] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [totp, setTotp] = useState('');
  const [needsTotp, setNeedsTotp] = useState(false);
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const identifier = () => (mobile ? { mobile } : { email });

  async function done(tokens: { accessToken: string; refreshToken: string } | undefined, err: unknown) {
    if (!tokens) {
      if ((err as { error?: { code?: string } })?.error?.code === 'MFA_REQUIRED') setNeedsTotp(true);
      setError(errorText(err, t('common.error')));
      return;
    }
    await session.signedIn(tokens);
    router.replace('/app/properties');
  }

  async function submitPassword(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const { data, error: err } = await api.POST('/api/v1/auth/login', {
      body: { email, password, device, ...(totp ? { totp } : {}) },
    });
    await done(data, err);
    setBusy(false);
  }

  async function sendCode(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const { data, error: err } = await api.POST('/api/v1/auth/otp/request', {
      body: { ...identifier(), purpose: 'login' },
    });
    if (data) setChallengeId(data.challengeId);
    else setError(errorText(err, t('common.error')));
    setBusy(false);
  }

  async function verifyCode(e: FormEvent) {
    e.preventDefault();
    if (!challengeId) return;
    setBusy(true);
    setError(null);
    const { data, error: err } = await api.POST('/api/v1/auth/otp/verify', {
      body: { challengeId, ...identifier(), code, device, ...(totp ? { totp } : {}) },
    });
    await done(data, err);
    setBusy(false);
  }

  return (
    <main className="mx-auto flex max-w-sm flex-col gap-6 px-4 py-12">
      <h1 className="text-2xl font-semibold">{t('signIn.title')}</h1>
      <div role="tablist" className="flex gap-2">
        {(['password', 'code'] as const).map((m) => (
          <Button
            key={m}
            role="tab"
            aria-selected={mode === m}
            variant={mode === m ? 'primary' : 'secondary'}
            onClick={() => {
              setMode(m);
              setError(null);
            }}
            type="button"
          >
            {t(m === 'password' ? 'signIn.password' : 'signIn.code')}
          </Button>
        ))}
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      {mode === 'password' ? (
        <form onSubmit={submitPassword} className="flex flex-col gap-4">
          <Field
            label={t('signIn.email')}
            type="email"
            autoComplete="username"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <Field
            label={t('signIn.password')}
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          {needsTotp && (
            <Field
              label={t('signIn.totp')}
              inputMode="numeric"
              pattern="\d{6}"
              value={totp}
              onChange={(e) => setTotp(e.target.value)}
            />
          )}
          <Button type="submit" disabled={busy}>
            {t('signIn.submit')}
          </Button>
        </form>
      ) : !challengeId ? (
        <form onSubmit={sendCode} className="flex flex-col gap-4">
          <Field
            label={t('signIn.mobile')}
            type="tel"
            placeholder="+91…"
            value={mobile}
            onChange={(e) => setMobile(e.target.value)}
          />
          <Field label={t('signIn.email')} type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
          <Button type="submit" disabled={busy || (!email && !mobile)}>
            {t('signIn.sendCode')}
          </Button>
        </form>
      ) : (
        <form onSubmit={verifyCode} className="flex flex-col gap-4">
          <Notice kind="info">{t('signIn.codeSent', { target: mobile || email })}</Notice>
          <Field
            label={t('signIn.enterCode')}
            inputMode="numeric"
            pattern="\d{6}"
            autoComplete="one-time-code"
            required
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
          {needsTotp && (
            <Field
              label={t('signIn.totp')}
              inputMode="numeric"
              pattern="\d{6}"
              value={totp}
              onChange={(e) => setTotp(e.target.value)}
            />
          )}
          <Button type="submit" disabled={busy}>
            {t('signIn.submit')}
          </Button>
        </form>
      )}
    </main>
  );
}
