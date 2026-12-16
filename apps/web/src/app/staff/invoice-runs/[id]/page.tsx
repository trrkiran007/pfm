import { redirect } from 'next/navigation';
import { noticeRedirect } from '../../../../lib/notice-routes';

/** R33 (M4): the notice link /staff/invoice-runs/{id} (ADR-0008, by UUID) redirects to its /app page. */
export default async function NoticeLinkPage({ params }: { readonly params: Promise<{ readonly id: string }> }) {
  const { id } = await params;
  redirect(noticeRedirect('staff/invoice-runs', id));
}
