'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Button, Card, Field, Notice, Select } from '../../../components/ui';
import type { ResponseOf } from '@propsquare/contracts/client';
import { api, errorText } from '../../../lib/api';
import { canShareInvitations, invitationDeliveryKey } from '../../../lib/communications';
import { t } from '../../../lib/i18n';
import { useSession } from '../../../lib/session';

type Users = ResponseOf<'/api/v1/tenant/users', 'get'>['items'];
type Invitations = ResponseOf<'/api/v1/tenant/invitations', 'get'>['items'];
const ROLES = ['TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT', 'FRONT_DESK', 'AUDITOR', 'CONSUMER'] as const;

/** IAM-03 / IAM-04 invitations, IAM-05 roles, IAM-09 deactivation. */
export default function StaffPage() {
  const { contexts, me } = useSession();
  const [users, setUsers] = useState<Users>([]);
  const [invites, setInvites] = useState<Invitations>([]);
  // OQ-396: the pending list is paged (cursor); "Show more" reads the next page, so every pending invitation can be reached.
  const [inviteCursor, setInviteCursor] = useState<string | null>(null);
  // R64 m5 (OQ-356): each reload of the list is a new generation; a "Show more" answer of an earlier one is ignored.
  const inviteGeneration = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [form, setForm] = useState({ email: '', role: 'FRONT_DESK' as (typeof ROLES)[number], propertyId: '' });
  const ctx = contexts?.contexts.find((c) => c.tenant.id === me?.context.tenantId);
  const propertyName = (id: string | null) =>
    id ? (ctx?.properties.find((p) => p.id === id)?.name ?? id.slice(0, 8)) : t('context.allProperties');

  const load = useCallback(async () => {
    const generation = ++inviteGeneration.current;
    const [u, i] = await Promise.all([
      api.GET('/api/v1/tenant/users'),
      api.GET('/api/v1/tenant/invitations', { params: { query: { status: 'pending' } } }),
    ]);
    if (generation !== inviteGeneration.current) return;
    if (u.data) setUsers(u.data.items);
    if (i.data) {
      setInvites(i.data.items);
      setInviteCursor(i.data.pageInfo.nextCursor ?? null);
    }
    if (u.error) setError(errorText(u.error, t('common.error')));
  }, []);
  useEffect(() => void load(), [load]);

  async function moreInvites() {
    if (!inviteCursor) return;
    const generation = inviteGeneration.current;
    const { data, error: err } = await api.GET('/api/v1/tenant/invitations', {
      params: { query: { status: 'pending', cursor: inviteCursor } },
    });
    if (generation !== inviteGeneration.current) return;
    if (!data) return setError(errorText(err, t('common.error')));
    setInvites((prev) => [...prev, ...data.items]);
    setInviteCursor(data.pageInfo.nextCursor ?? null);
  }

  async function invite(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const { error: err } = await api.POST('/api/v1/tenant/invitations', {
      body: { email: form.email, role: form.role, propertyIds: form.role === 'TENANT_ADMIN' ? [] : [form.propertyId] },
    });
    if (err) return setError(errorText(err, t('common.error')));
    setInfo(t('common.saved'));
    setForm({ ...form, email: '' });
    await load();
  }

  async function deactivate(userId: string, name: string) {
    if (!window.confirm(t('staff.deactivateConfirm', { name }))) return;
    const { error: err } = await api.POST('/api/v1/tenant/users/{userId}/deactivate', { params: { path: { userId } } });
    if (err) setError(errorText(err, t('common.error')));
    await load();
  }

  async function revoke(invitationId: string) {
    const { error: err } = await api.POST('/api/v1/tenant/invitations/{invitationId}/revoke', {
      params: { path: { invitationId } },
    });
    if (err) setError(errorText(err, t('common.error')));
    await load();
  }

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('staff.title')}</h1>
      {error && <Notice kind="error">{error}</Notice>}
      {info && <Notice kind="info">{info}</Notice>}
      <Card title={t('nav.staff')}>
        <ul className="divide-y divide-slate-200 dark:divide-slate-800">
          {users.map((u) => (
            <li key={u.userId} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <span>
                <span className="font-medium">{u.displayName ?? u.email ?? u.mobile}</span>
                <span className="block text-sm text-slate-600 dark:text-slate-400">
                  {u.assignments.map((a) => `${t(`role.${a.role}`)} · ${propertyName(a.propertyId)}`).join(', ')}
                </span>
              </span>
              {u.userId !== me?.user.id && (
                <Button variant="secondary" onClick={() => void deactivate(u.userId, u.displayName ?? u.email ?? '')}>
                  {t('staff.deactivate')}
                </Button>
              )}
            </li>
          ))}
        </ul>
      </Card>
      <Card title={t('staff.invite')}>
        <form onSubmit={invite} className="grid gap-3 sm:grid-cols-3">
          <Field
            label={t('signIn.email')}
            type="email"
            required
            value={form.email}
            onChange={(e) => setForm({ ...form, email: e.target.value })}
          />
          <Select
            label={t('staff.role')}
            value={form.role}
            onChange={(e) => setForm({ ...form, role: e.target.value as typeof form.role })}
          >
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {t(`role.${r}`)}
              </option>
            ))}
          </Select>
          {form.role !== 'TENANT_ADMIN' && (
            <Select
              label={t('staff.properties')}
              required
              value={form.propertyId}
              onChange={(e) => setForm({ ...form, propertyId: e.target.value })}
            >
              <option value="">—</option>
              {ctx?.properties.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
          )}
          <div className="sm:col-span-3">
            <Button type="submit">{t('staff.invite')}</Button>
          </div>
        </form>
      </Card>
      <Card title={t('staff.invitations')}>
        {invites.length === 0 ? (
          <p>{t('common.empty')}</p>
        ) : (
          <ul className="divide-y divide-slate-200 dark:divide-slate-800">
            {invites.map((i) => (
              <li key={i.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span>
                  {i.target} · {t(`role.${i.role}`)}
                  {/* OQ-396 (R34, R61): the delivery state the server reports: awaiting or shared in person, else sent. */}
                  <span className="block text-xs text-slate-600 dark:text-slate-400">
                    {t(invitationDeliveryKey(i.delivery))}
                  </span>
                </span>
                <span className="flex flex-wrap gap-2">
                  {i.delivery && canShareInvitations(me?.grants.map((g) => g.role) ?? []) && (
                    <Link
                      className="rounded-md border border-slate-300 px-4 py-2 text-sm font-medium underline dark:border-slate-700"
                      href={`/app/staff/invitations/${i.id}/share`}
                    >
                      {t('comms.share.open')}
                    </Link>
                  )}
                  <Button variant="secondary" onClick={() => void revoke(i.id)}>
                    {t('staff.revoke')}
                  </Button>
                </span>
              </li>
            ))}
          </ul>
        )}
        {inviteCursor && (
          <div className="mt-2">
            <Button variant="secondary" onClick={() => void moreInvites()}>
              {t('comms.more')}
            </Button>
          </div>
        )}
      </Card>
    </div>
  );
}
