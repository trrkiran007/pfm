/**
 * RCT-08 / OQ-98 / OQ-160 / ADR-0008 A2 (I5 slice 8): the public receipt verification page. The token comes from the URL
 * fragment (never a path or query) and is POSTed in the body; the answer shows exactly five fields and the status.
 */
const STATUSES = ['VALID', 'CANCELLED', 'SUBJECT_TO_REALISATION'] as const;
export type VerificationStatus = (typeof STATUSES)[number];

/** The token from `#<token>` (spaces of a printed code removed); null when there is none or it cannot be one. */
export function tokenFromHash(hash: string): string | null {
  let raw = hash.replace(/^#/, '');
  try {
    raw = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const token = raw.replace(/\s+/g, '');
  return token.length > 0 && token.length <= 256 ? token : null;
}

export type VerifyOutcome =
  | {
      readonly kind: 'result';
      readonly number: string;
      readonly date: string;
      readonly amount: { readonly minor: number; readonly currency: string };
      readonly propertyName: string;
      readonly status: VerificationStatus;
    }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'rate_limited' }
  | { readonly kind: 'update_required' }
  | { readonly kind: 'error' };

/** The page's state for an answer: the five fields only on a well-formed 200; one not-found message otherwise. */
export function verifyOutcomeOf(status: number, body: unknown): VerifyOutcome {
  if (status === 429) return { kind: 'rate_limited' };
  if (status === 426) return { kind: 'update_required' };
  if (status === 404) return { kind: 'not_found' };
  if (status !== 200) return { kind: 'error' };
  const b = (body ?? {}) as Record<string, unknown>;
  const amount = (b.amount ?? {}) as Record<string, unknown>;
  const wellFormed =
    typeof b.number === 'string' &&
    typeof b.date === 'string' &&
    typeof b.propertyName === 'string' &&
    typeof amount.currency === 'string' &&
    Number.isSafeInteger(amount.minor) &&
    (STATUSES as readonly unknown[]).includes(b.status);
  if (!wellFormed) return { kind: 'not_found' };
  return {
    kind: 'result',
    number: b.number as string,
    date: b.date as string,
    amount: { minor: amount.minor as number, currency: amount.currency as string },
    propertyName: b.propertyName as string,
    status: b.status as VerificationStatus,
  };
}

/**
 * OQ-160 (I5 slice 8 fix, architect m6): reads the token from the fragment, then replaces the fragment away with
 * history.replaceState (path and query kept), so the token stays in neither the address bar nor the history entry.
 */
export function readFragmentToken(win: {
  readonly location: { readonly hash: string; readonly pathname: string; readonly search: string };
  readonly history: { replaceState(data: unknown, unused: string, url?: string): void };
}): string | null {
  const hash = win.location.hash;
  if (!hash) return null;
  const token = tokenFromHash(hash);
  win.history.replaceState(null, '', `${win.location.pathname}${win.location.search}`);
  return token;
}
