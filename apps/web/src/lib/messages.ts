import { errorCodeOf, errorMessageKey } from './errors';
import { t } from './i18n';

/** A translated, user-facing message for an API error: the code's message plus any field messages. */
export function apiMessage(error: unknown): string {
  const base = t(errorMessageKey(errorCodeOf(error)));
  const fields = ((error as { error?: { details?: Array<Record<string, unknown>> } } | undefined)?.error?.details ?? [])
    .filter((d) => typeof d.field === 'string')
    .map((d) => `${String(d.field)}: ${String(d.message ?? '')}`);
  return fields.length > 0 ? `${base} — ${fields.join('; ')}` : base;
}
