import messages from '../../messages/en.json';
import { t } from '../i18n';

const keys = messages as Record<string, string>;

/** OQ-121: the label of an API enum value; a value added later shows a neutral label, never a raw message key. */
export function enumLabel(prefix: string, value: string): string {
  const key = `${prefix}.${value}`;
  return keys[key] !== undefined ? t(key) : t('payments.unknownValue', { value });
}

/** PAY-10 / RCT-03: a collector by the staff display name the server gave, or by its kind. */
export function collectorLabel(c: { readonly kind: string; readonly displayName: string | null }): string {
  if (c.kind === 'staff') return c.displayName ?? t('payments.collections.staffUnnamed');
  return enumLabel('payments.collections.collector', c.kind);
}
