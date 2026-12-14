import { redirect } from 'next/navigation';

/**
 * R50 B1: `/app` is the app home a notice link lands on when its record has no page of its own (the announcement link, or a link
 * that is not a known path with a UUID). The home page sends a signed-in user to their properties and anyone else to sign-in.
 */
export default function AppHome() {
  redirect('/');
}
