import { redirect } from 'next/navigation';
import { noticeRedirect } from '../../../../lib/notice-routes';

/** COM-04 (I7 slice 9, OQ-430, OQ-445): the notice link /me/announcements/{id} (by UUID) redirects to the consumer page. */
export default async function NoticeLinkPage({ params }: { readonly params: Promise<{ readonly id: string }> }) {
  const { id } = await params;
  redirect(noticeRedirect('me/announcements', id));
}
