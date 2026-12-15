'use client';

import Link from 'next/link';
import { CommsGate } from '../../../components/communications-ui';
import { Card } from '../../../components/ui';
import {
  canCreateAnnouncements,
  canEditComms,
  canEditReminders,
  canReadComms,
  canSeeUsage,
  type Role,
} from '../../../lib/communications';
import { t } from '../../../lib/i18n';

/** COM-01..COM-09 (I7 slice 9, OQ-338): the staff communications area of the active property; each link is a real page (R33). */
export default function CommunicationsHubPage() {
  return <CommsGate allowed={canReadComms}>{({ roles }) => <Hub roles={roles} />}</CommsGate>;
}

function Hub({ roles }: { roles: readonly Role[] }) {
  const links: Array<[string, string, string]> = [
    ['/app/communications/announcements', 'comms.announcements.title', 'comms.hub.announcements'],
    ['/app/communications/messages', 'comms.messages.title', 'comms.hub.messages'],
    ['/app/communications/templates', 'comms.templates.title', 'comms.hub.templates'],
    ...(canEditReminders(roles)
      ? ([['/app/communications/reminders', 'comms.reminders.title', 'comms.hub.reminders']] as Array<
          [string, string, string]
        >)
      : []),
    ...(canEditComms(roles)
      ? ([['/app/communications/settings', 'comms.settings.title', 'comms.hub.settings']] as Array<
          [string, string, string]
        >)
      : []),
    ...(canSeeUsage(roles)
      ? ([['/app/communications/usage', 'comms.usage.title', 'comms.hub.usage']] as Array<[string, string, string]>)
      : []),
  ];
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('comms.hub.title')}</h1>
      <div className="grid gap-4 sm:grid-cols-2">
        {links.map(([href, title, help]) => (
          <Card key={href} title={t(title)}>
            <p className="mb-2 text-sm">{t(help)}</p>
            <Link className="text-sm font-medium underline" href={href}>
              {t('comms.hub.open', { name: t(title) })}
            </Link>
          </Card>
        ))}
      </div>
      {canCreateAnnouncements(roles) && (
        <p className="text-sm">
          <Link className="underline" href="/app/communications/announcements#compose">
            {t('comms.announcements.compose')}
          </Link>
        </p>
      )}
    </div>
  );
}
