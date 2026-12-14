import { redirect } from 'next/navigation';
import { noticeRedirect } from '../../../../lib/notice-routes';

/** R50 B1 (COM-04): the notice link /me/announcements/{id} (by UUID) redirects to the app home (no consumer page yet). */
export default async function NoticeLinkPage({ params }: { readonly params: Promise<{ readonly id: string }> }) {
  const { id } = await params;
  redirect(noticeRedirect('me/announcements', id));
}
