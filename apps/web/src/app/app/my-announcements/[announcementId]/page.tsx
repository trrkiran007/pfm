'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { ReadStates, useLatestRead } from '../../../../components/communications-ui';
import { Card } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { formatInstant } from '../../../../lib/format';
import { t } from '../../../../lib/i18n';
import { useActiveProperty } from '../../../../lib/use-property';

/**
 * COM-04 (OQ-430, OQ-445): one announcement addressed to the caller, with its attachments behind short-lived signed links
 * (API-07). The notice link /me/announcements/{id} lands here. Another member's or property's announcement is the server's 404.
 */
export default function MyAnnouncementPage() {
  const prop = useActiveProperty();
  const { announcementId } = useParams<{ announcementId: string }>();
  const read = useLatestRead(
    () => api.GET('/api/v1/me/announcements/{announcementId}', { params: { path: { announcementId } } }),
    [announcementId, prop.propertyId],
  );
  const a = read.data;
  return (
    <div className="flex flex-col gap-6">
      <p className="text-sm">
        <Link className="underline" href="/app/my-announcements">
          {t('comms.myAnnouncements.back')}
        </Link>
      </p>
      <ReadStates state={read.state} error={read.error} onReload={read.reload}>
        {a && (
          <>
            <h1 className="break-words text-2xl font-semibold">{a.title}</h1>
            {a.publishedAt && (
              <p className="text-sm text-slate-600 dark:text-slate-400">
                {formatInstant(a.publishedAt, prop.timezone)}
              </p>
            )}
            <Card title={t('comms.myAnnouncements.message')}>
              <p className="whitespace-pre-line break-words">{a.body}</p>
            </Card>
            <Card title={t('comms.attachments.title')}>
              {a.attachments.length === 0 ? (
                <p className="text-sm">{t('comms.attachments.none')}</p>
              ) : (
                <ul className="flex flex-col gap-2 text-sm">
                  {a.attachments.map((f) => (
                    <li key={f.id}>
                      {f.downloadUrl ? (
                        <a className="underline" href={f.downloadUrl} rel="noopener noreferrer" target="_blank">
                          {f.fileName}
                        </a>
                      ) : (
                        <span>
                          {f.fileName} ({t('comms.attachments.unavailable')})
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </>
        )}
      </ReadStates>
    </div>
  );
}
