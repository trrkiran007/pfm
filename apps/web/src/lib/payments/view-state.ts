import { errorCodeOf } from '../errors';

/** CLAUDE.md section 16 (I5 slice 8): the loading, empty, error and ready states every payment screen shows. */
export type ViewState = 'loading' | 'error' | 'empty' | 'ready';

/** A list: loading until the first page answers; an error only when nothing could be shown. */
export function listState(items: readonly unknown[] | null, error: unknown): ViewState {
  if (items === null) return error !== null && error !== undefined ? 'error' : 'loading';
  return items.length === 0 ? 'empty' : 'ready';
}

/** One record: loading, an error, or ready. */
export function itemState(item: unknown, error: unknown): Exclude<ViewState, 'empty'> {
  if (item !== null && item !== undefined) return 'ready';
  return error !== null && error !== undefined ? 'error' : 'loading';
}

export type PdfOutcome =
  | { readonly kind: 'open'; readonly url: string }
  | { readonly kind: 'preparing' }
  | { readonly kind: 'error'; readonly error: unknown };

/** RCT-01 / API-07: a signed link opens; 409 pdf_not_rendered means the worker is still rendering it. */
export function pdfOutcome(
  res: { data?: { url: string }; error?: unknown; response?: { status: number } } | null,
): PdfOutcome {
  if (res === null) return { kind: 'error', error: { error: { code: 'NETWORK' } } };
  if (res.data) return { kind: 'open', url: res.data.url };
  const details = (res.error as { error?: { details?: Array<Record<string, unknown>> } } | undefined)?.error?.details;
  if (res.response?.status === 409 && (details ?? []).some((d) => d.reason === 'pdf_not_rendered'))
    return { kind: 'preparing' };
  return { kind: 'error', error: res.error ?? { error: { code: errorCodeOf(res.error) ?? 'NETWORK' } } };
}
