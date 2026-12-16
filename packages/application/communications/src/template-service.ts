import {
  abortable,
  activeTenant,
  AppErrorCodes,
  appError,
  auditBy,
  guard,
  notFoundLogged,
  type IdempotencyClaim,
  type Page,
  type RequestMeta,
} from '@propsquare/application-kernel';
import {
  NOTICE_CATALOGUE,
  allowedMergeFields,
  catalogueEntry,
  editTemplate,
  effectiveTemplates,
  isOfferedTo,
  maskEmail,
  maskPhone,
  renderTemplate,
  renderWhatsApp,
  sampleValuesFor,
  untrackedReference,
  whatsAppSkipReason,
  type CatalogueEntry,
  type ChannelKind,
  type RenderedMessage,
  type RenderedWhatsApp,
  type TemplateEdit,
  type WhatsAppApprovalStatus,
} from '@propsquare/domain-communications';
import {
  authorizePlatform,
  domainError,
  err,
  ok,
  type Actor,
  type DomainError,
  type Permission,
  type Result,
} from '@propsquare/shared-kernel';
import type {
  CommunicationsDeps,
  CommunicationsTx,
  PropertyMessagingFacts,
  R,
  StoredTemplate,
  StoredWhatsAppMapping,
  TemplateRevisionChange,
} from './ports';

/** NFR-07 / I7.md "Endpoints": test sends per user per hour. */
export const TEST_SENDS_PER_USER_PER_HOUR = 10;
const TEST_SEND_WINDOW_SECONDS = 3600;

export interface WhatsAppChoiceView {
  readonly id: string;
  readonly providerTemplateName: string;
  readonly language: string;
  readonly variables: readonly string[];
  readonly bodyPreview: string;
}

export interface TemplateWhatsAppView {
  readonly mappingId: string | null;
  readonly providerTemplateName: string | null;
  readonly language: string | null;
  readonly variables: readonly string[];
  readonly bodyPreview: string | null;
  readonly approvalStatus: WhatsAppApprovalStatus | null;
  /** OQ-334: only an approved mapping is ever sent. */
  readonly usable: boolean;
  /** The approved mappings of this key and language a property may choose. */
  readonly choices: readonly WhatsAppChoiceView[];
}

/** COM-05: a template as staff see it (the effective one of its key, channel and language). */
export interface TemplateView {
  readonly id: string;
  readonly templateKey: string;
  readonly notificationType: string | null;
  readonly channel: ChannelKind;
  readonly language: string;
  readonly source: 'platform' | 'property';
  readonly subject: string | null;
  readonly body: string | null;
  readonly mergeFields: readonly string[];
  readonly version: number;
  readonly updatedAt: string;
  readonly whatsapp: TemplateWhatsAppView | null;
}

export interface TemplateFilter {
  readonly templateKey?: string | undefined;
  readonly channel?: ChannelKind | undefined;
}

/** m6 / API-08: a page of a bounded list; `cursor` is the opaque `nextCursor` of the previous page. */
export interface ListPage {
  readonly limit: number;
  readonly cursor?: string | undefined;
}

export interface TemplatePreview {
  readonly templateId: string;
  readonly templateKey: string;
  readonly channel: ChannelKind;
  readonly rendered: RenderedMessage | RenderedWhatsApp;
}

export interface TestSendResult {
  readonly templateId: string;
  readonly templateKey: string;
  readonly channel: ChannelKind;
  /** Masked: the destination itself is never answered, stored or audited. */
  readonly sentTo: string;
  readonly sentAt: string;
}

export interface WhatsAppMappingView {
  readonly id: string;
  readonly templateKey: string;
  readonly provider: string;
  readonly providerTemplateName: string;
  readonly language: string;
  readonly variables: readonly string[];
  readonly bodyPreview: string;
  readonly approvalStatus: WhatsAppApprovalStatus;
  readonly statusSyncedAt: string | null;
  readonly version: number;
  readonly updatedAt: string;
}

export interface WhatsAppSyncResult {
  readonly changed: number;
  readonly templates: readonly WhatsAppMappingView[];
}

interface Entered {
  readonly tenantId: string;
  readonly propertyId: string;
  readonly facts: PropertyMessagingFacts;
}

// OQ-351 (owner ruling R9): templates are their own resource; preview and test send need update (OQ-338).
const READ: Permission = 'notification_template:read';
const WRITE: Permission = 'notification_template:update';
const ENTITY = 'notification_template';

const forbidden = (permission: string): DomainError =>
  domainError('FORBIDDEN', 'You do not have permission for this action', [{ permission }]);
const versionConflict = (): DomainError =>
  appError(AppErrorCodes.VERSION_CONFLICT, 'The template was changed by someone else; reload and retry');

const catalogueOrder = new Map(NOTICE_CATALOGUE.map((e, i) => [e.templateKey, i]));

const badCursor = (): DomainError =>
  domainError('VALIDATION_FAILED', 'The cursor is not valid for this list', [{ field: 'cursor', code: 'invalid' }]);

/**
 * m6 / API-08: keyset paging of a bounded list already in its sort order. The cursor names the sort key of the last item
 * answered; the next page starts at the first item after it, so an item removed meanwhile never shifts a page.
 */
function pageOf<T, K>(
  items: readonly T[],
  keyOf: (t: T) => K,
  compare: (a: K, b: K) => number,
  encode: (k: K) => string,
  decode: (c: string) => K | null,
  page: ListPage,
): Result<Page<T>, DomainError> {
  let from = 0;
  if (page.cursor !== undefined) {
    const after = decode(page.cursor);
    if (after === null) return err(badCursor());
    from = items.findIndex((t) => compare(keyOf(t), after) > 0);
    if (from < 0) from = items.length;
  }
  const slice = items.slice(from, from + page.limit);
  const last = slice.at(-1);
  const more = from + page.limit < items.length;
  return ok({ items: slice, nextCursor: more && last !== undefined ? encode(keyOf(last)) : null });
}

type TemplateSortKey = readonly [number, number, string];
const CHANNEL_ORDER: readonly ChannelKind[] = ['in_app', 'email', 'whatsapp', 'sms', 'push'];
const cmpTuple = (a: readonly (number | string)[], b: readonly (number | string)[]): number => {
  for (let i = 0; i < a.length; i++) {
    const x = a[i] as number | string;
    const y = b[i] as number | string;
    if (x < y) return -1;
    if (x > y) return 1;
  }
  return 0;
};
const templateCursor = {
  key: (t: TemplateView): TemplateSortKey => [
    catalogueOrder.get(t.templateKey) ?? -1,
    CHANNEL_ORDER.indexOf(t.channel),
    t.language,
  ],
  encode: (k: TemplateSortKey): string => {
    const entry = NOTICE_CATALOGUE[k[0]];
    return `${entry?.templateKey ?? ''}|${CHANNEL_ORDER[k[1]] ?? ''}|${k[2]}`;
  },
  decode: (c: string): TemplateSortKey | null => {
    const [key, channel, language, ...rest] = c.split('|');
    const at = catalogueOrder.get(key ?? '');
    const ch = CHANNEL_ORDER.indexOf((channel ?? '') as ChannelKind);
    if (rest.length || at === undefined || ch < 0 || !/^[a-z]{2}(_[A-Z]{2})?$/.test(language ?? '')) return null;
    return [at, ch, language as string];
  },
};
const mappingCursor = {
  key: (m: WhatsAppMappingView): readonly [string, string, string] => [
    m.templateKey,
    m.providerTemplateName,
    m.language,
  ],
  encode: (k: readonly [string, string, string]): string => k.join('|'),
  decode: (c: string): readonly [string, string, string] | null => {
    const parts = c.split('|');
    if (parts.length !== 3 || parts.some((p) => p.length === 0 || p.length > 512)) return null;
    return [parts[0] as string, parts[1] as string, parts[2] as string];
  },
};

function mappingView(m: StoredWhatsAppMapping): WhatsAppMappingView {
  return {
    id: m.id,
    templateKey: m.templateKey,
    provider: m.provider,
    providerTemplateName: m.providerTemplateName,
    language: m.language,
    variables: [...m.variables],
    bodyPreview: m.bodyPreview,
    approvalStatus: m.approvalStatus,
    statusSyncedAt: m.statusSyncedAt ? m.statusSyncedAt.toISOString() : null,
    version: m.version,
    updatedAt: m.updatedAt.toISOString(),
  };
}

function templateView(
  entry: CatalogueEntry,
  row: StoredTemplate,
  mappings: readonly StoredWhatsAppMapping[],
): TemplateView {
  let whatsapp: TemplateWhatsAppView | null = null;
  if (row.channel === 'whatsapp') {
    const m = mappings.find((x) => x.id === row.whatsappTemplateId) ?? null;
    whatsapp = {
      mappingId: m?.id ?? null,
      providerTemplateName: m?.providerTemplateName ?? null,
      language: m?.language ?? null,
      variables: m ? [...m.variables] : [],
      bodyPreview: m?.bodyPreview ?? null,
      approvalStatus: m?.approvalStatus ?? null,
      usable: m !== null && whatsAppSkipReason(m) === null,
      choices: mappings
        .filter(
          (x) => x.templateKey === row.templateKey && x.language === row.language && whatsAppSkipReason(x) === null,
        )
        .map((x) => ({
          id: x.id,
          providerTemplateName: x.providerTemplateName,
          language: x.language,
          variables: [...x.variables],
          bodyPreview: x.bodyPreview,
        })),
    };
  }
  return {
    id: row.id,
    templateKey: row.templateKey,
    notificationType: entry.notificationType,
    channel: row.channel,
    language: row.language,
    source: row.tenantId === null ? 'platform' : 'property',
    subject: row.subject,
    body: row.body,
    mergeFields: [...allowedMergeFields(entry)],
    version: row.version,
    updatedAt: row.updatedAt.toISOString(),
    whatsapp,
  };
}

/** The catalogue entry of a row the property may see: offered (COM-08), not secret (OQ-331), a channel of the key. */
function offeredEntry(row: StoredTemplate, facts: PropertyMessagingFacts): CatalogueEntry | null {
  const entry = catalogueEntry(row.templateKey);
  if (!entry || !isOfferedTo(entry, facts.notificationTypes) || !entry.channels.includes(row.channel)) return null;
  if (row.tenantId !== null && row.propertyId !== facts.id) return null;
  return entry;
}

/**
 * COM-05, COM-08, COM-15 (I7.md "Templates and rendering"; OQ-334, OQ-338): the property's notification templates. Platform
 * defaults apply until the property overrides a key and channel; editing a default creates the override, reset removes it. Staff
 * with announcement read see the templates (a consumer never does); only the tenant admin and the property manager edit, reset,
 * preview and test-send. Previews use synthetic sample data only. A test send goes to the caller's own verified address through
 * the channel port with no database transaction open (ADR-0018), is rate limited and idempotent (ADR-0007).
 */
export class TemplateService {
  constructor(private readonly d: CommunicationsDeps) {}

  private async enter(
    actor: Actor,
    propertyId: string,
    permission: Permission,
    meta: RequestMeta,
    entityId: string | null,
    write: boolean,
  ): R<Entered> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const target = { tenantId: tid.value, propertyId, entityType: ENTITY, entityId };
    const g = await guard(this.d.denials, actor, permission, target, meta);
    if (!g.ok) return g;
    // OQ-351: the notification_template rows carry no qualifier; a qualified grant would not reach templates.
    if (!g.value.unrestricted) return err(forbidden(permission));
    const [facts] = await this.d.properties.facts(tid.value, [propertyId]);
    if (!facts || facts.id !== propertyId) return notFoundLogged(this.d.denials, actor, permission, target, meta);
    if (!(await this.d.modules.isEnabled(tid.value, propertyId)))
      return err(
        appError(AppErrorCodes.MODULE_DISABLED, 'The communications module is not enabled for this property', [
          { module: 'communications' },
        ]),
      );
    if (write && facts.status === 'archived')
      return err(appError(AppErrorCodes.PROPERTY_ARCHIVED, 'The property is archived'));
    return ok({ tenantId: tid.value, propertyId, facts });
  }

  private scope(e: Entered, actor: Actor) {
    return { tenantId: e.tenantId, propertyId: e.propertyId, userId: actor.userId };
  }

  /**
   * BR-ACC-01: a template that is missing, of another tenant or property, or not offered is NOT_FOUND, and the attempt is
   * recorded after the transaction closed (B2: never a second connection while one is held).
   */
  private async withTemplate<T>(
    actor: Actor,
    e: Entered,
    permission: Permission,
    templateId: string,
    meta: RequestMeta,
    fn: (tx: CommunicationsTx, row: StoredTemplate, entry: CatalogueEntry) => Promise<Result<T, DomainError>>,
  ): R<T> {
    let denied = false;
    const r = await abortable(() =>
      this.d.uow.run(this.scope(e, actor), async (tx) => {
        const row = await tx.templates.get(templateId, { forUpdate: true });
        const entry = row ? offeredEntry(row, e.facts) : null;
        if (!row || !entry) {
          denied = true;
          return err(domainError('NOT_FOUND', 'Not found'));
        }
        return fn(tx, row, entry);
      }),
    );
    if (denied)
      return notFoundLogged(
        this.d.denials,
        actor,
        permission,
        { tenantId: e.tenantId, propertyId: e.propertyId, entityType: ENTITY, entityId: templateId },
        meta,
      );
    return r;
  }

  async list(actor: Actor, propertyId: string, filter: TemplateFilter, meta: RequestMeta): R<TemplateView[]> {
    const e = await this.enter(actor, propertyId, READ, meta, null, false);
    if (!e.ok) return e;
    return this.d.uow.run(this.scope(e.value, actor), async (tx) => {
      const rows = await tx.templates.listVisible({
        ...(filter.templateKey ? { templateKey: filter.templateKey } : {}),
        ...(filter.channel ? { channel: filter.channel } : {}),
      });
      const mappings = await tx.whatsapp.list();
      // Contract-tester item 13: only rows the property may see take part in choosing the effective one, so another
      // property's override (were RLS ever to leak it) never hides this property's default.
      const offered = rows.filter((row) => offeredEntry(row, e.value.facts) !== null);
      const views: { entry: CatalogueEntry; row: StoredTemplate }[] = [];
      for (const row of effectiveTemplates(offered)) {
        const entry = offeredEntry(row, e.value.facts);
        if (entry) views.push({ entry, row });
      }
      views.sort((a, b) =>
        cmpTuple(
          templateCursor.key(templateView(a.entry, a.row, [])),
          templateCursor.key(templateView(b.entry, b.row, [])),
        ),
      );
      return ok(views.map((v) => templateView(v.entry, v.row, mappings)));
    });
  }

  /** m6 / API-08: the same list, one page at a time (`limit`, `cursor`). */
  async page(
    actor: Actor,
    propertyId: string,
    filter: TemplateFilter,
    page: ListPage,
    meta: RequestMeta,
  ): R<Page<TemplateView>> {
    const all = await this.list(actor, propertyId, filter, meta);
    if (!all.ok) return all;
    return pageOf(all.value, templateCursor.key, cmpTuple, templateCursor.encode, templateCursor.decode, page);
  }

  private revision(
    tx: CommunicationsTx,
    row: Pick<
      StoredTemplate,
      | 'id'
      | 'tenantId'
      | 'propertyId'
      | 'templateKey'
      | 'channel'
      | 'language'
      | 'subject'
      | 'body'
      | 'whatsappTemplateId'
    >,
    templateVersion: number,
    change: TemplateRevisionChange,
  ): Promise<void> {
    return tx.revisions.append({
      id: this.d.ids.next(),
      templateId: row.id,
      templateVersion,
      tenantId: row.tenantId,
      propertyId: row.propertyId,
      templateKey: row.templateKey,
      channel: row.channel,
      language: row.language,
      subject: row.subject,
      body: row.body,
      whatsappTemplateId: row.whatsappTemplateId,
      change,
    });
  }

  async update(
    actor: Actor,
    propertyId: string,
    templateId: string,
    edit: TemplateEdit,
    version: number,
    meta: RequestMeta,
  ): R<TemplateView> {
    const e = await this.enter(actor, propertyId, WRITE, meta, templateId, true);
    if (!e.ok) return e;
    const now = this.d.clock.now();
    return this.withTemplate(actor, e.value, WRITE, templateId, meta, async (tx, row, entry) => {
      if (row.version !== version) return err(versionConflict());
      const mappings = edit.whatsappTemplateId ? await tx.whatsapp.getMany([edit.whatsappTemplateId]) : [];
      const content = editTemplate(entry, row, edit, mappings);
      if (!content.ok) return content;
      const allMappings = await tx.whatsapp.list();
      const audit = { entityType: ENTITY, tenantId: e.value.tenantId, propertyId, ...auditBy(actor, meta) };
      const before = { subject: row.subject, body: row.body, whatsappTemplateId: row.whatsappTemplateId };
      if (row.tenantId === null) {
        if (await tx.templates.findOverride(row.templateKey, row.channel, row.language, { forUpdate: true }))
          return err(versionConflict());
        const override: StoredTemplate = {
          id: this.d.ids.next(),
          tenantId: e.value.tenantId,
          propertyId,
          templateKey: row.templateKey,
          channel: row.channel,
          language: row.language,
          ...content.value,
          version: 1,
          updatedAt: now,
        };
        const { updatedAt: _u, ...insert } = override;
        if (!(await tx.templates.insertOverride(insert))) return err(versionConflict());
        await this.revision(tx, override, 1, 'created');
        await tx.audit.record({
          ...audit,
          action: 'communications.template.overridden',
          entityId: override.id,
          before: { defaultId: row.id, ...before },
          after: { templateKey: row.templateKey, channel: row.channel, ...content.value },
        });
        return ok(templateView(entry, override, allMappings));
      }
      const updated = await tx.templates.update(row.id, content.value, version);
      if (!updated) return err(versionConflict());
      await this.revision(tx, updated, updated.version, 'edited');
      await tx.audit.record({
        ...audit,
        action: 'communications.template.updated',
        entityId: row.id,
        before,
        after: { ...content.value },
      });
      return ok(templateView(entry, updated, allMappings));
    });
  }

  async reset(
    actor: Actor,
    propertyId: string,
    templateId: string,
    version: number,
    meta: RequestMeta,
  ): R<TemplateView> {
    const e = await this.enter(actor, propertyId, WRITE, meta, templateId, true);
    if (!e.ok) return e;
    const now = this.d.clock.now();
    return this.withTemplate(actor, e.value, WRITE, templateId, meta, async (tx, row, entry) => {
      if (row.tenantId === null)
        return err(
          appError(AppErrorCodes.INVALID_STATE, 'A platform default cannot be reset; only a property override can'),
        );
      if (row.version !== version) return err(versionConflict());
      // OQ-348: the default must exist before the override goes; otherwise nothing changes and the answer is a stable code.
      const rows = await tx.templates.listVisible({ templateKey: row.templateKey, channel: row.channel });
      const effective = rows.find((t) => t.tenantId === null && t.language === row.language);
      if (!effective)
        return err(
          appError(
            AppErrorCodes.TEMPLATE_DEFAULT_MISSING,
            'This notice has no platform default to fall back to; the override is kept',
            [{ templateKey: row.templateKey, channel: row.channel, language: row.language }],
          ),
        );
      if (!(await tx.templates.softDelete(row.id, version, now))) return err(versionConflict());
      await this.revision(tx, row, version + 1, 'reset');
      await tx.audit.record({
        action: 'communications.template.reset',
        entityType: ENTITY,
        entityId: row.id,
        tenantId: e.value.tenantId,
        propertyId,
        ...auditBy(actor, meta),
        before: { subject: row.subject, body: row.body, whatsappTemplateId: row.whatsappTemplateId },
        after: null,
      });
      return ok(templateView(entry, effective, await tx.whatsapp.list()));
    });
  }

  private async rendered(
    tx: CommunicationsTx,
    e: Entered,
    row: StoredTemplate,
    entry: CatalogueEntry,
    draft: TemplateEdit,
  ): R<RenderedMessage | RenderedWhatsApp> {
    const ctx = { timeZone: e.facts.timezone };
    const sample = sampleValuesFor(entry);
    if (row.channel === 'whatsapp') {
      if (draft.subject != null || draft.body != null) {
        const refused = editTemplate(entry, row, draft);
        if (!refused.ok) return refused;
      }
      const mappingId = draft.whatsappTemplateId ?? row.whatsappTemplateId;
      const [mapping] = mappingId ? await tx.whatsapp.getMany([mappingId]) : [];
      // m5: a mapping of the notice in the template's own language only.
      if (!mapping || mapping.templateKey !== row.templateKey || mapping.language !== row.language)
        return err(
          appError(AppErrorCodes.TEMPLATE_NOT_APPROVED, 'No approved WhatsApp template is mapped', [
            { reason: 'template_not_approved' },
          ]),
        );
      return renderWhatsApp(entry, mapping, sample, ctx);
    }
    const content =
      draft.subject !== undefined || draft.body !== undefined || draft.whatsappTemplateId != null
        ? editTemplate(entry, row, draft)
        : ok({ subject: row.subject, body: row.body, whatsappTemplateId: null });
    if (!content.ok) return content;
    return renderTemplate(entry, { ...row, ...content.value }, sample, ctx);
  }

  async preview(
    actor: Actor,
    propertyId: string,
    templateId: string,
    draft: TemplateEdit,
    meta: RequestMeta,
  ): R<TemplatePreview> {
    const e = await this.enter(actor, propertyId, WRITE, meta, templateId, false);
    if (!e.ok) return e;
    return this.withTemplate(actor, e.value, WRITE, templateId, meta, async (tx, row, entry) => {
      const r = await this.rendered(tx, e.value, row, entry, draft);
      if (!r.ok) return r;
      return ok({ templateId: row.id, templateKey: row.templateKey, channel: row.channel, rendered: r.value });
    });
  }

  async testSend(
    actor: Actor,
    propertyId: string,
    templateId: string,
    idempotency: { readonly key: string; readonly requestHash: string },
    meta: RequestMeta,
  ): R<TestSendResult> {
    const e = await this.enter(actor, propertyId, WRITE, meta, templateId, true);
    if (!e.ok) return e;
    const tenantId = e.value.tenantId;
    const scope = { tenantId, propertyId, userId: actor.userId };
    const claim: IdempotencyClaim = {
      key: idempotency.key,
      requestHash: idempotency.requestHash,
      tenantId,
      actorId: actor.userId,
      now: this.d.clock.now(),
    };
    // OQ-352 (owner ruling R10): the key is claimed in a transaction of its own that commits before anything is sent. A
    // completed key answers its first answer; a key still claimed by a request at the provider is 409 IDEMPOTENCY_IN_PROGRESS;
    // the same key with another request is 422 IDEMPOTENCY_KEY_REUSED.
    const claimed = await abortable(() => this.d.uow.run(scope, async (tx) => ok(await tx.idempotency.claim(claim))));
    if (!claimed.ok) return claimed;
    if (claimed.value.kind === 'replay') return ok(claimed.value.body as TestSendResult);
    const release = () => this.d.uow.run(scope, (tx) => tx.idempotency.release(claim));
    let sent: Result<{ body: TestSendResult; clientReference: string }, DomainError>;
    try {
      sent = await this.sendTest(actor, e.value, templateId, meta);
    } catch (error) {
      await release();
      throw error;
    }
    if (!sent.ok) {
      await release();
      return sent;
    }
    const { body, clientReference } = sent.value;
    return abortable(() =>
      this.d.uow.run(scope, async (tx) => {
        await tx.idempotency.complete(claim, { status: 200, body });
        await tx.audit.record({
          action: 'communications.template.test-sent',
          entityType: ENTITY,
          entityId: body.templateId,
          tenantId,
          propertyId,
          ...auditBy(actor, meta),
          after: { templateKey: body.templateKey, channel: body.channel, clientReference },
        });
        return ok(body);
      }),
    );
  }

  /** Render, check consent, contact and the limit, then call the provider with no transaction open (ADR-0018). */
  private async sendTest(
    actor: Actor,
    e: Entered,
    templateId: string,
    meta: RequestMeta,
  ): R<{ body: TestSendResult; clientReference: string }> {
    const tenantId = e.tenantId;
    const prepared = await this.withTemplate(actor, e, WRITE, templateId, meta, async (tx, row, entry) => {
      if (row.channel === 'in_app')
        return err(appError(AppErrorCodes.INVALID_STATE, 'An in-app template has no test send; preview it instead'));
      const r = await this.rendered(tx, e, row, entry, {});
      if (!r.ok) return r;
      return ok({ row, rendered: r.value });
    });
    if (!prepared.ok) return prepared;
    const { row, rendered } = prepared.value;
    // OQ-330: WhatsApp goes only to someone who consented; then to the caller's own verified contact only.
    if (rendered.channel === 'whatsapp' && !(await this.d.consent.hasConsent(tenantId, actor.userId, e.propertyId)))
      return err(
        appError(AppErrorCodes.WHATSAPP_CONSENT_REQUIRED, 'WhatsApp messages need your recorded consent (OQ-330)'),
      );
    const contact = (await this.d.contacts.contacts(tenantId, [actor.userId])).get(actor.userId) ?? null;
    const to = rendered.channel === 'whatsapp' ? (contact?.mobile ?? null) : (contact?.email ?? null);
    if (!to)
      return err(
        appError(AppErrorCodes.UNVERIFIED_IDENTIFIER, 'A test is sent only to your own verified contact', [
          { channel: row.channel },
        ]),
      );
    const limit = await this.d.limiter.hit(
      `com:test-send:${actor.userId}`,
      TEST_SENDS_PER_USER_PER_HOUR,
      TEST_SEND_WINDOW_SECONDS,
    );
    if (!limit.allowed) return err(appError(AppErrorCodes.RATE_LIMITED, 'Too many test sends; try again later'));
    // R28 M5: a test send has no message; its reference is marked so the webhook skips its callbacks (no unmatched alert).
    const clientReference = untrackedReference(this.d.ids.next());
    const sent =
      rendered.channel === 'whatsapp'
        ? await this.d.whatsapp.send({
            clientReference,
            to,
            providerTemplateName: rendered.providerTemplateName,
            language: rendered.language,
            variables: rendered.variables,
          })
        : rendered.channel === 'email'
          ? await this.d.email.send({
              clientReference,
              to,
              subject: rendered.subject,
              text: rendered.text,
              html: rendered.html,
            })
          : null;
    if (!sent || !sent.ok)
      return err(
        appError(AppErrorCodes.CHANNEL_UNAVAILABLE, 'The channel cannot send now; try again later', [
          { channel: row.channel, failure: sent && !sent.ok ? sent.failure : 'not_configured' },
        ]),
      );
    return ok({
      clientReference,
      body: {
        templateId: row.id,
        templateKey: row.templateKey,
        channel: row.channel,
        sentTo: rendered.channel === 'whatsapp' ? maskPhone(to) : maskEmail(to),
        sentAt: this.d.clock.now().toISOString(),
      },
    });
  }
}

/**
 * COM-15 / OQ-334: the platform admin manages the WhatsApp template mappings centrally. The list and the provider sync are
 * platform console actions (ADM-05: a non-admin gets NOT_FOUND). Sync copies the provider's approval status onto each mapping
 * and audits every change; an unapproved mapping is never used.
 */
export class WhatsAppTemplateAdminService {
  constructor(private readonly d: CommunicationsDeps) {}

  private platformScope(actor: Actor) {
    return { tenantId: null, propertyId: null, userId: actor.userId, scope: 'platform' as const };
  }

  async list(actor: Actor): R<WhatsAppMappingView[]> {
    const a = authorizePlatform(actor, 'platform.messaging:read');
    if (!a.ok) return a;
    return this.d.uow.run(this.platformScope(actor), async (tx) => {
      const rows = (await tx.whatsapp.list()).map(mappingView);
      // The order the cursor follows (the repository's order too): key, provider name, language.
      return ok(rows.sort((x, y) => cmpTuple(mappingCursor.key(x), mappingCursor.key(y))));
    });
  }

  /** m6 / API-08: the mapping list one page at a time (`limit`, `cursor`). */
  async page(actor: Actor, page: ListPage): R<Page<WhatsAppMappingView>> {
    const all = await this.list(actor);
    if (!all.ok) return all;
    return pageOf(all.value, mappingCursor.key, cmpTuple, mappingCursor.encode, mappingCursor.decode, page);
  }

  async sync(actor: Actor, meta: RequestMeta): R<WhatsAppSyncResult> {
    const a = authorizePlatform(actor, 'platform.messaging:update');
    if (!a.ok) return a;
    const directory = await this.d.whatsappDirectory.list();
    if (!directory.ok)
      return err(
        appError(AppErrorCodes.CHANNEL_UNAVAILABLE, 'The WhatsApp provider cannot be reached; try again later'),
      );
    const now = this.d.clock.now();
    return abortable(() =>
      this.d.uow.run(this.platformScope(actor), async (tx) => {
        let changed = 0;
        for (const m of await tx.whatsapp.list()) {
          const remote = directory.templates.find(
            (t) => t.name === m.providerTemplateName && t.language === m.language,
          );
          if (!remote || remote.status === m.approvalStatus) continue;
          if (!(await tx.whatsapp.setStatus(m.id, remote.status, now, m.version))) return err(versionConflict());
          changed += 1;
          await tx.audit.record({
            action: 'communications.whatsapp-template.status-synced',
            entityType: 'whatsapp_template',
            entityId: m.id,
            tenantId: null,
            propertyId: null,
            ...auditBy(actor, meta),
            before: { approvalStatus: m.approvalStatus },
            after: { approvalStatus: remote.status },
          });
        }
        const rows = await tx.whatsapp.list();
        return ok({ changed, templates: rows.map(mappingView) });
      }),
    );
  }
}
