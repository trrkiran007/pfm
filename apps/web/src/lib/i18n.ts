import messages from '../messages/en.json';

/** NFR-15: every UI string comes from messages/<lang>.json (English in MVP). */
export type MessageKey = keyof typeof messages;

export function t(key: MessageKey | string, vars?: Record<string, string | number>): string {
  const template = (messages as Record<string, string>)[key] ?? key;
  return vars ? template.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? '')) : template;
}
