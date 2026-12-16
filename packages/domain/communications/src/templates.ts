import { domainError, err, isUuid, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import type { ChannelKind } from './channels';
import {
  formatInstantDmyHm,
  formatLocalDateDmy,
  formatPaiseInr,
  isCountValue,
  isDateValue,
  isInstantValue,
  isMoneyValue,
} from './formatting';
import { MERGE_FIELDS, MERGE_FIELD_NAME_RE, type MergeValue, type MergeValues } from './merge-fields';
import { allowedMergeFields, type CatalogueEntry } from './notice-catalogue';

/**
 * COM-05 (I7.md "Templates and rendering"): a template row. A platform default has no tenant and no property; a property
 * override names both. One row per scope, key, channel and language (`en` in MVP; COM-14 is R2). Email and in-app rows carry a
 * subject (the in-app title) and a body; a WhatsApp row names its approved provider mapping instead (OQ-334). The DLT columns of
 * the stored row are SMS shape only (OQ-319, R1) and play no part here.
 */
export interface NotificationTemplate {
  readonly id: string;
  readonly tenantId: string | null;
  readonly propertyId: string | null;
  readonly templateKey: string;
  readonly channel: ChannelKind;
  readonly language: string;
  readonly subject: string | null;
  readonly body: string | null;
  readonly whatsappTemplateId: string | null;
  readonly version: number;
}

export const isPlatformDefault = (t: Pick<NotificationTemplate, 'tenantId'>): boolean => t.tenantId === null;

/** COM-15 / OQ-334: the provider's approval of a WhatsApp template, synchronised from Touchbaze. */
export const WhatsAppApprovalStatuses = ['pending', 'approved', 'rejected', 'paused'] as const;
export type WhatsAppApprovalStatus = (typeof WhatsAppApprovalStatuses)[number];

export const isWhatsAppApprovalStatus = (v: unknown): v is WhatsAppApprovalStatus =>
  typeof v === 'string' && (WhatsAppApprovalStatuses as readonly string[]).includes(v);

/**
 * COM-15 / OQ-334: a template key mapped to the provider's approved template (name and language) and its ordered variables,
 * each a merge field of the key. Managed centrally; a property only chooses among approved mappings of the key.
 */
export interface WhatsAppMapping {
  readonly id: string;
  readonly templateKey: string;
  readonly providerTemplateName: string;
  readonly language: string;
  readonly variables: readonly string[];
  /** The approved provider text with `{{1}}`..`{{n}}` placeholders (synthetic in development), used for previews. */
  readonly bodyPreview: string;
  readonly approvalStatus: WhatsAppApprovalStatus;
  readonly version: number;
}

export type RenderedMessage =
  | { readonly channel: 'email'; readonly subject: string; readonly text: string; readonly html: string }
  | { readonly channel: 'in_app'; readonly title: string; readonly body: string };

export interface RenderedWhatsApp {
  readonly channel: 'whatsapp';
  readonly providerTemplateName: string;
  readonly language: string;
  readonly variables: readonly string[];
  readonly preview: string;
}

export interface RenderContext {
  /** The property's IANA timezone: instants are shown in it (BR-MNY-06). */
  readonly timeZone: string;
}

export const TemplateErrorCodes = {
  TEMPLATE_MERGE_FIELD_UNKNOWN: 'TEMPLATE_MERGE_FIELD_UNKNOWN',
  TEMPLATE_NOT_APPROVED: 'TEMPLATE_NOT_APPROVED',
  MERGE_VALUE_MISSING: 'MERGE_VALUE_MISSING',
  MERGE_VALUE_INVALID: 'MERGE_VALUE_INVALID',
} as const;

export const SUBJECT_MAX_LENGTH = 200;
export const EMAIL_BODY_MAX_LENGTH = 5000;
export const IN_APP_BODY_MAX_LENGTH = 1000;

const invalid = (field: string, message: string): DomainError =>
  domainError('VALIDATION_FAILED', 'Validation failed', [{ field, message }]);

const PLACEHOLDER_RE = /\{\{([^{}]*)\}\}/g;

/**
 * COM-05: the merge fields a text names, in order. A placeholder is `{{name}}` (spaces inside the braces allowed); a brace pair
 * that is not part of a well-formed placeholder is a malformed text (VALIDATION_FAILED, 400 on the API).
 */
export function parseMergeFields(text: string, field = 'body'): Result<string[], DomainError> {
  const names: string[] = [];
  let rest = '';
  let last = 0;
  for (const m of text.matchAll(PLACEHOLDER_RE)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const name = (m[1] ?? '').trim();
    if (!MERGE_FIELD_NAME_RE.test(name) || text[start - 1] === '{' || text[end] === '}')
      return err(invalid(field, `malformed merge field at position ${start}`));
    names.push(name);
    rest += text.slice(last, start);
    last = end;
  }
  rest += text.slice(last);
  const stray = rest.search(/\{\{|\}\}/);
  if (stray >= 0) return err(invalid(field, 'malformed merge field: unmatched braces'));
  return ok(names);
}

function unknownFields(entry: CatalogueEntry, field: string, names: readonly string[]): Record<string, unknown>[] {
  const allowed = new Set(allowedMergeFields(entry));
  return [...new Set(names)].filter((n) => !allowed.has(n)).map((mergeField) => ({ field, mergeField }));
}

const unknownError = (details: Record<string, unknown>[]): DomainError =>
  domainError(
    TemplateErrorCodes.TEMPLATE_MERGE_FIELD_UNKNOWN,
    'The template names a merge field this notice does not offer',
    details,
  );

export interface TemplateContent {
  readonly subject: string | null | undefined;
  readonly body: string | null | undefined;
}

/**
 * COM-05 save rules for email and in-app text: a subject (the in-app title) of 1 to 200 characters on one line, a body of 1 to
 * 5,000 (email) or 1,000 (in-app) characters, and only merge fields of the key's allowlist (TEMPLATE_MERGE_FIELD_UNKNOWN, 400: R11 / OQ-353).
 * WhatsApp text is never edited per property (OQ-334).
 */
export function validateTemplateContent(
  entry: CatalogueEntry,
  channel: ChannelKind,
  content: TemplateContent,
): Result<{ subject: string; body: string }, DomainError> {
  if (!entry.channels.includes(channel)) return err(invalid('channel', `this notice is not written for ${channel}`));
  if (channel === 'whatsapp')
    return err(invalid('body', 'WhatsApp text is the approved provider template; choose an approved mapping instead'));
  const subject = content.subject ?? '';
  const body = content.body ?? '';
  if (subject.trim().length === 0) return err(invalid('subject', 'is required'));
  if (subject.length > SUBJECT_MAX_LENGTH)
    return err(invalid('subject', `must be at most ${SUBJECT_MAX_LENGTH} characters`));
  if (/[\r\n]/.test(subject)) return err(invalid('subject', 'must be one line'));
  if (body.trim().length === 0) return err(invalid('body', 'is required'));
  const maxBody = channel === 'email' ? EMAIL_BODY_MAX_LENGTH : IN_APP_BODY_MAX_LENGTH;
  if (body.length > maxBody) return err(invalid('body', `must be at most ${maxBody} characters`));
  const s = parseMergeFields(subject, 'subject');
  if (!s.ok) return s;
  const b = parseMergeFields(body, 'body');
  if (!b.ok) return b;
  const unknown = [...unknownFields(entry, 'subject', s.value), ...unknownFields(entry, 'body', b.value)];
  if (unknown.length) return err(unknownError(unknown));
  return ok({ subject, body });
}

function formatValue(name: string, value: MergeValue, ctx: RenderContext): Result<string, DomainError> {
  const kind = MERGE_FIELDS[name];
  const bad = () =>
    err(
      domainError(TemplateErrorCodes.MERGE_VALUE_INVALID, 'A merge value has the wrong shape', [{ mergeField: name }]),
    );
  switch (kind) {
    case 'money':
      return isMoneyValue(value) ? ok(formatPaiseInr(BigInt(value))) : bad();
    case 'date':
      return isDateValue(value) ? ok(formatLocalDateDmy(String(value))) : bad();
    case 'datetime':
      return isInstantValue(value) ? ok(formatInstantDmyHm(String(value), ctx.timeZone)) : bad();
    case 'count':
      return isCountValue(value) ? ok(String(value)) : bad();
    case undefined:
      return bad();
    default:
      return typeof value === 'string' ? ok(value) : bad();
  }
}

/** Replaces every placeholder of `text` with its formatted value; `line` keeps the result on one line (subjects, titles). */
function fill(text: string, values: MergeValues, ctx: RenderContext, line: boolean): Result<string, DomainError> {
  let failure: DomainError | null = null;
  const out = text.replace(PLACEHOLDER_RE, (_, raw: string) => {
    if (failure) return '';
    const name = raw.trim();
    const value = values[name];
    if (value === undefined || value === null) {
      failure = domainError(TemplateErrorCodes.MERGE_VALUE_MISSING, 'A merge value is missing', [{ mergeField: name }]);
      return '';
    }
    const f = formatValue(name, value, ctx);
    if (!f.ok) {
      failure = f.error;
      return '';
    }
    return line ? f.value.replace(/\s*[\r\n]+\s*/g, ' ') : f.value;
  });
  return failure ? err(failure) : ok(out);
}

const escapeHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/**
 * COM-05: render an email or in-app template with resolved values. The stored text is checked against the key's allowlist again;
 * a field the text names without a value is MERGE_VALUE_MISSING (never rendered blank). The HTML email escapes every value and
 * the template text; subjects and titles stay on one line whatever the values hold.
 */
export function renderTemplate(
  entry: CatalogueEntry,
  template: Pick<NotificationTemplate, 'templateKey' | 'channel' | 'subject' | 'body'>,
  values: MergeValues,
  ctx: RenderContext,
): Result<RenderedMessage, DomainError> {
  if (template.templateKey !== entry.templateKey) return err(invalid('templateKey', 'does not match the notice'));
  const content = validateTemplateContent(entry, template.channel, template);
  if (!content.ok) return content;
  const subject = fill(content.value.subject, values, ctx, true);
  if (!subject.ok) return subject;
  const body = fill(content.value.body, values, ctx, false);
  if (!body.ok) return body;
  if (template.channel === 'email')
    return ok({
      channel: 'email',
      subject: subject.value,
      text: body.value,
      html: escapeHtml(body.value).replace(/\r?\n/g, '<br>\n'),
    });
  return ok({ channel: 'in_app', title: subject.value, body: body.value });
}

/** OQ-334: only an approved mapping is ever used; anything else is skipped with `template_not_approved`. */
export const whatsAppSkipReason = (mapping: Pick<WhatsAppMapping, 'approvalStatus'>): 'template_not_approved' | null =>
  mapping.approvalStatus === 'approved' ? null : 'template_not_approved';

const notApproved = (): DomainError =>
  domainError(TemplateErrorCodes.TEMPLATE_NOT_APPROVED, 'The WhatsApp template is not approved by the provider', [
    { reason: 'template_not_approved' },
  ]);

/**
 * COM-15: a mapping serves one non-secret key with a WhatsApp channel; each variable is an allowed, non-secret merge field of the
 * key, and the preview text uses exactly the placeholders `{{1}}`..`{{n}}` for its n variables.
 */
export function validateWhatsAppMapping(
  entry: CatalogueEntry,
  mapping: Pick<WhatsAppMapping, 'templateKey' | 'variables' | 'bodyPreview'>,
): Result<true, DomainError> {
  if (entry.secret || !entry.channels.includes('whatsapp'))
    return err(invalid('templateKey', 'this notice is not sent by WhatsApp'));
  if (mapping.templateKey !== entry.templateKey)
    return err(invalid('templateKey', 'the mapping serves another notice'));
  const allowed = new Set(allowedMergeFields(entry));
  const unknown = mapping.variables
    .filter((v) => !allowed.has(v) || MERGE_FIELDS[v] === 'secret')
    .map((mergeField) => ({ field: 'variables', mergeField }));
  if (unknown.length) return err(unknownError(unknown));
  const used = new Set<number>();
  for (const m of mapping.bodyPreview.matchAll(/\{\{([^{}]*)\}\}/g)) {
    const n = Number(m[1]);
    if (!/^[1-9][0-9]*$/.test(m[1] ?? '')) return err(invalid('bodyPreview', 'placeholders are {{1}} to {{n}}'));
    used.add(n);
  }
  const expected = mapping.variables.map((_, i) => i + 1);
  if (used.size !== expected.length || !expected.every((n) => used.has(n)))
    return err(invalid('bodyPreview', 'placeholders must be {{1}} to {{n}}, one per variable'));
  return ok(true);
}

/**
 * COM-15: the provider message of an approved mapping: its ordered variable values (one line each, as WhatsApp requires) and the
 * filled preview text. An unapproved mapping never renders (TEMPLATE_NOT_APPROVED).
 */
export function renderWhatsApp(
  entry: CatalogueEntry,
  mapping: WhatsAppMapping,
  values: MergeValues,
  ctx: RenderContext,
): Result<RenderedWhatsApp, DomainError> {
  const valid = validateWhatsAppMapping(entry, mapping);
  if (!valid.ok) return valid;
  if (whatsAppSkipReason(mapping)) return err(notApproved());
  const variables: string[] = [];
  for (const name of mapping.variables) {
    const value = values[name];
    if (value === undefined || value === null)
      return err(
        domainError(TemplateErrorCodes.MERGE_VALUE_MISSING, 'A merge value is missing', [{ mergeField: name }]),
      );
    // OQ-388 (R32): a link is sent as the UUID suffix of the template's URL button; the provider template holds the prefix.
    if (name.endsWith('.link')) {
      const suffix = typeof value === 'string' ? (value.split('/').pop() ?? '') : '';
      if (!isUuid(suffix))
        return err(
          domainError(TemplateErrorCodes.MERGE_VALUE_MISSING, 'A merge value is missing', [{ mergeField: name }]),
        );
      variables.push(suffix);
      continue;
    }
    const f = formatValue(name, value, ctx);
    if (!f.ok) return f;
    variables.push(f.value.replace(/\s+/g, ' ').trim());
  }
  const preview = mapping.bodyPreview.replace(
    /\{\{([1-9][0-9]*)\}\}/g,
    (_, n: string) => variables[Number(n) - 1] ?? '',
  );
  return ok({
    channel: 'whatsapp',
    providerTemplateName: mapping.providerTemplateName,
    language: mapping.language,
    variables,
    preview,
  });
}

/**
 * COM-05: the effective templates of one property: per key, channel and language, the property's override when there is one,
 * otherwise the platform default. Rows of other properties must not be passed in (RLS already keeps them out).
 */
export function effectiveTemplates<T extends NotificationTemplate>(rows: readonly T[]): T[] {
  const chosen = new Map<string, T>();
  for (const row of rows) {
    const k = `${row.templateKey}|${row.channel}|${row.language}`;
    const seen = chosen.get(k);
    if (!seen || (isPlatformDefault(seen) && !isPlatformDefault(row))) chosen.set(k, row);
  }
  return rows.filter((r) => chosen.get(`${r.templateKey}|${r.channel}|${r.language}`) === r);
}

export interface TemplateEdit {
  readonly subject?: string | null | undefined;
  readonly body?: string | null | undefined;
  readonly whatsappTemplateId?: string | null | undefined;
}

/**
 * COM-05 / OQ-334: the content an edit leaves. Email and in-app: the given subject and body (an absent one keeps the current
 * text), checked by `validateTemplateContent`. WhatsApp: only the choice of another approved mapping of the same key and
 * language; text is refused.
 */
export function editTemplate(
  entry: CatalogueEntry,
  current: NotificationTemplate,
  edit: TemplateEdit,
  mappings: readonly WhatsAppMapping[] = [],
): Result<{ subject: string | null; body: string | null; whatsappTemplateId: string | null }, DomainError> {
  if (current.channel === 'whatsapp') {
    if (edit.subject != null || edit.body != null)
      return err(
        invalid('body', 'WhatsApp text is the approved provider template; choose an approved mapping instead'),
      );
    if (!edit.whatsappTemplateId) return err(invalid('whatsappTemplateId', 'is required for a WhatsApp template'));
    const m = mappings.find((x) => x.id === edit.whatsappTemplateId);
    if (!m) return err(invalid('whatsappTemplateId', 'is not a WhatsApp mapping'));
    if (m.templateKey !== entry.templateKey || m.language !== current.language)
      return err(invalid('whatsappTemplateId', 'maps another notice or language'));
    if (whatsAppSkipReason(m)) return err(notApproved());
    return ok({ subject: null, body: null, whatsappTemplateId: m.id });
  }
  if (edit.whatsappTemplateId != null)
    return err(invalid('whatsappTemplateId', 'only a WhatsApp template names a mapping'));
  const subject = edit.subject !== undefined ? edit.subject : current.subject;
  const body = edit.body !== undefined ? edit.body : current.body;
  const v = validateTemplateContent(entry, current.channel, { subject, body });
  if (!v.ok) return v;
  return ok({ subject: v.value.subject, body: v.value.body, whatsappTemplateId: null });
}

const VERSIONED_NAME_RE = /^(.*)_v([1-9][0-9]*)$/;

/**
 * OQ-388 (R32): the mapping to use for `chosen`: a mapping of the same key and language whose provider name is the same base with a
 * higher `_v<n>` and which is approved supersedes it (the highest such); until then `chosen` is used.
 */
export function supersedingWhatsAppMapping<M extends WhatsAppMapping>(chosen: M, candidates: readonly M[]): M {
  const own = VERSIONED_NAME_RE.exec(chosen.providerTemplateName);
  if (!own) return chosen;
  let best = chosen;
  let bestN = Number(own[2]);
  for (const m of candidates) {
    const v = VERSIONED_NAME_RE.exec(m.providerTemplateName);
    if (!v || v[1] !== own[1] || m.templateKey !== chosen.templateKey || m.language !== chosen.language) continue;
    if (Number(v[2]) > bestN && whatsAppSkipReason(m) === null) {
      best = m;
      bestN = Number(v[2]);
    }
  }
  return best;
}

/** OQ-394 / R32 m3: the largest receipt PDF an email attaches (5 MB). */
export const RECEIPT_PDF_MAX_BYTES = 5 * 1024 * 1024;

/** OQ-394 / R32 m3: a receipt PDF may be attached when it is 1 byte to 5 MB and starts with the `%PDF` magic; else link-only. */
export function isReceiptPdf(content: Uint8Array): boolean {
  return (
    content.byteLength >= 4 &&
    content.byteLength <= RECEIPT_PDF_MAX_BYTES &&
    content[0] === 0x25 &&
    content[1] === 0x50 &&
    content[2] === 0x44 &&
    content[3] === 0x46
  );
}
