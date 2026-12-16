/**
 * R33 (M4, I7 slice 5 fix pass): the notice links the server builds (ADR-0008: /me/<records>/{id} for members and
 * /staff/<records>/{id} for staff, by UUID only) and the existing /app page each lands on. A record without its own consumer page
 * lands on its list. Each thin route under src/app/me and src/app/staff redirects through noticeRedirect.
 */
export const NOTICE_ROUTES: Readonly<Record<string, (id: string) => string>> = {
  'me/invoices': (id) => `/app/my-billing/invoices/${id}`,
  'me/receipts': () => '/app/my-billing/receipts',
  'me/payments': () => '/app/my-billing/payments',
  'me/bookings': (id) => `/app/my-bookings/${id}`,
  'staff/invoices': (id) => `/app/billing/invoices/${id}`,
  'staff/receipts': (id) => `/app/payments/receipts/${id}`,
  'staff/payments': (id) => `/app/payments/${id}`,
  'staff/bookings': (id) => `/app/bookings/${id}`,
  'staff/invoice-runs': (id) => `/app/billing/runs/${id}`,
  // I7 slice 9 (COM-04, OQ-430, OQ-445): the consumer announcement page replaces the interim landing on the app home (R50 B1).
  'me/announcements': (id) => `/app/my-announcements/${id}`,
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The /app page of a notice link; anything that is not a known path with a UUID lands on the app home. */
export function noticeRedirect(path: string, id: string): string {
  const to = NOTICE_ROUTES[path];
  return to && UUID_RE.test(id) ? to(id) : '/app';
}

/**
 * R32 m9: the invitation token travels in the fragment (`/invite#token=...`, never sent to a server or kept in logs). R67 (S-M3):
 * only the fragment is read; a `?token=` query is ignored (it would have reached the server and its logs). `strip` says the address
 * carries a token (fragment or query) and must be replaced by the bare path (history.replaceState), so it leaves the address bar
 * and the history.
 */
export function inviteTokenFrom(loc: { readonly hash: string; readonly search: string }): {
  readonly token: string;
  readonly strip: boolean;
} {
  const fromHash = new URLSearchParams(loc.hash.replace(/^#/, '')).get('token') ?? '';
  const inQuery = new URLSearchParams(loc.search).has('token');
  return { token: fromHash, strip: fromHash !== '' || inQuery };
}
