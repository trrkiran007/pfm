import {
  abort,
  abortable,
  appError,
  AppErrorCodes,
  auditBy,
  must,
  type RequestMeta,
} from '@propsquare/application-kernel';
import {
  changeFinancialYearStart,
  DEFAULT_SIGNED_LINK_SECONDS,
  mergeBillingSettings,
  rekeyPlan,
  signedLinkSecondsOf,
  type BillingSettings,
} from '@propsquare/domain-receivables';
import { domainError, err, localDateInZone, ok, type Actor } from '@propsquare/shared-kernel';
import { auditDenialAfter, enter, versionConflict, type Entered } from './access';
import { copyTemplateChargeHeads } from './template-heads';

import { DEFAULT_SETTINGS_DTO, type BillingSettingsDto } from './dto';

/** R1 / API-07: the billing settings as the API shows them, with the signed-link lifetime of the property. */
export interface BillingSettingsView extends BillingSettingsDto {
  readonly signedLinkSeconds: number;
}
import { datedHolders, holderOf, refusePrefixClash } from './prefix-rules';
import type {
  BillingFlag,
  CollectingEntityRow,
  NumberSeriesRow,
  R,
  ReceivablesDeps,
  ReceivablesTx,
  StoredPrefixHolder,
} from './ports';

const isLive = (entity: CollectingEntityRow): boolean => entity.cancelledAt === null;
const registrationKey = (entity: CollectingEntityRow): string => entity.taxRegistration ?? '';

/** Q-12: a P1 setting changes only while its flag is on. The flag never blocks another setting. */
const FLAGGED_SETTINGS = [
  { field: 'proRataEnabled', flag: 'bil.pro_rata' },
  { field: 'parkingIncluded', flag: 'prk.billing' },
] as const satisfies readonly { field: keyof BillingSettings; flag: BillingFlag }[];

/** BIL-04 / ADM-04: the property's billing settings. Reads answer the BRD defaults when nothing is stored. */
export class BillingSettingsService {
  constructor(private readonly d: ReceivablesDeps) {}

  async get(actor: Actor, propertyId: string, meta: RequestMeta): R<BillingSettingsDto> {
    const e = await enter(this.d, actor, propertyId, 'billing_setup:read', meta, { type: 'billing_settings' });
    if (!e.ok) return e;
    return this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
      const stored = await tx.settings.get();
      if (!stored) return ok(DEFAULT_SETTINGS_DTO());
      return ok({ ...stored.settings, version: stored.version });
    });
  }

  /** R1 / API-07: the settings with the signed-link lifetime (the API view; `get` keeps the BIL-04 shape). */
  async view(actor: Actor, propertyId: string, meta: RequestMeta): R<BillingSettingsView> {
    const e = await enter(this.d, actor, propertyId, 'billing_setup:read', meta, { type: 'billing_settings' });
    if (!e.ok) return e;
    return this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
      const stored = await tx.settings.get();
      if (!stored) return ok({ ...DEFAULT_SETTINGS_DTO(), signedLinkSeconds: DEFAULT_SIGNED_LINK_SECONDS });
      return ok({ ...stored.settings, version: stored.version, signedLinkSeconds: stored.signedLinkSeconds });
    });
  }

  /**
   * BIL-04 / OQ-73: change any settings field the patch names. Optimistic version: the defaults are read at version 1
   * and the first change creates the stored row at version 2. The start of the financial year locks once any series has
   * issued a number (OQ-68).
   */
  async update(
    actor: Actor,
    propertyId: string,
    patch: Partial<BillingSettings> & { readonly signedLinkSeconds?: number },
    expectedVersion: number,
    meta: RequestMeta,
  ): R<BillingSettingsView> {
    const e = await enter(this.d, actor, propertyId, 'billing_setup:update', meta, { type: 'billing_settings' });
    if (!e.ok) return e;
    // D2: a PATCH that names no setting is refused before anything is written (no version bump, no audit row).
    if (Object.values(patch).every((v) => v === undefined))
      return err(
        domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [
          { field: 'body', message: 'nothing to change' },
        ]),
      );
    // R1: the link lifetime is validated before anything is written (a value outside 60 to 900 is never clamped).
    const { signedLinkSeconds: linkPatch, ...settingsPatch } = patch;
    const linkSeconds = linkPatch === undefined ? undefined : signedLinkSecondsOf(linkPatch);
    if (linkSeconds && !linkSeconds.ok) return err(linkSeconds.error);
    // Read before the transaction opens (no second connection inside one), and only for a setting the patch names.
    const switchedOff = new Set<BillingFlag>();
    for (const { field, flag } of FLAGGED_SETTINGS)
      if (patch[field] !== undefined && !(await this.d.flags.isEnabled(e.value.tenantId, flag))) switchedOff.add(flag);

    // BIL-01: the template's charge heads are read before the transaction opens; they are copied only at first setup.
    const template = await this.d.parties.templateChargeHeads(e.value.tenantId, propertyId);
    return auditDenialAfter(this.d, actor, 'billing_setup:update', e.value, propertyId, meta, () =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const current = await tx.settings.lockGateForUpdate();
          if (current.version !== expectedVersion) abort(versionConflict());
          // The copied heads are counted in this write's own audit row (one row per write, as ADM-01 asserts).
          const copy =
            current.version === 1
              ? await copyTemplateChargeHeads(
                  this.d.ids,
                  tx,
                  { tenantId: e.value.tenantId, propertyId, userId: actor.userId },
                  template,
                )
              : { copied: 0, skipped: 0 };
          const next = must(mergeBillingSettings(current.settings, settingsPatch));
          const link = linkSeconds?.ok ? linkSeconds.value : current.signedLinkSeconds;
          // Restating the stored value is not a change (BIL-14, PRK-09).
          for (const { field, flag } of FLAGGED_SETTINGS)
            if (switchedOff.has(flag) && next[field] !== current.settings[field])
              abort(appError(AppErrorCodes.FEATURE_DISABLED, 'This setting is not enabled', [{ field }]));
          const from = current.settings.financialYearStartMonth;
          const to = next.financialYearStartMonth;
          if (to !== from) {
            const entities = await tx.entities.listForProperty();
            // Lock order: the gate, the registrations (ascending), then the series rows last (ADR-0015).
            const holders = new Map<string, StoredPrefixHolder[]>();
            for (const key of [...new Set(entities.filter(isLive).map(registrationKey))].sort())
              holders.set(key, await tx.prefixes.lockHolders(key === '' ? null : key));
            // OQ-68: the rows are locked before the check, so a number being taken is seen as the first use.
            const series = await tx.series.listForProperty({ forUpdate: true });
            must(changeFinancialYearStart({ from, to, anySeriesUsed: await tx.series.anyUsedInProperty() }));
            await this.rekeyUnusedSeries(tx, actor, e.value, propertyId, meta, { from, to, series, entities, holders });
          }
          if (!(await tx.settings.save(next, link, expectedVersion))) abort(versionConflict());
          await tx.audit.record({
            ...auditBy(actor, meta),
            action: 'receivables.billing_settings.updated',
            entityType: 'billing_settings',
            entityId: current.propertyId,
            tenantId: e.value.tenantId,
            propertyId,
            before: { ...current.settings, signedLinkSeconds: current.signedLinkSeconds },
            after: {
              ...next,
              signedLinkSeconds: link,
              chargeHeadsCopied: copy.copied,
              chargeHeadsSkipped: copy.skipped,
            },
          });
          return ok({ ...next, signedLinkSeconds: link, version: expectedVersion + 1 });
        }),
      ),
    );
  }

  /**
   * M3 / OQ-68: a new start month re-keys every unused series (the start month is locked once any is used). Runs in
   * the settings transaction under the posting gate, with the rows locked, so no posting sees a half-moved year. A
   * prefix clash is a 409 that rolls the whole settings change back; every moved series is audited.
   */
  private async rekeyUnusedSeries(
    tx: ReceivablesTx,
    actor: Actor,
    e: Entered,
    propertyId: string,
    meta: RequestMeta,
    change: {
      from: number;
      to: number;
      series: readonly NumberSeriesRow[];
      entities: readonly CollectingEntityRow[];
      holders: ReadonlyMap<string, readonly StoredPrefixHolder[]>;
    },
  ): Promise<void> {
    const now = this.d.clock.now();
    const today = localDateInZone(now, e.timezone);
    const steps = rekeyPlan({
      today,
      fromMonth: change.from,
      toMonth: change.to,
      entities: change.entities,
      series: change.series.map((r) => ({ id: r.id, entityId: r.collectingEntityId, financialYear: r.financialYear })),
    });
    // OQ-69 / OQ-84: judged on the years as they will be, carried prefixes included, before anything is written.
    const yearOf = new Map(steps.map((s) => [s.id, s.to]));
    const after = change.series.map((r) => ({ ...r, financialYear: yearOf.get(r.id) ?? r.financialYear }));
    const live = change.entities.filter(isLive);
    for (const [key, stored] of change.holders) {
      const own = live
        .filter((entity) => registrationKey(entity) === key)
        .map((entity) => holderOf(entity, after, change.to, today));
      const elsewhere = datedHolders(
        stored.filter((h) => h.propertyId !== propertyId),
        { propertyId, today },
        now,
      );
      for (const self of own) refusePrefixClash(self, [...elsewhere, ...own.filter((other) => other !== self)]);
    }
    const rows = new Map(change.series.map((r) => [r.id, r]));
    for (const step of steps) {
      const row = rows.get(step.id) as NumberSeriesRow;
      const moved = { ...row, financialYear: step.to, version: row.version + 1 };
      if (!(await tx.series.update(moved, row.version))) abort(versionConflict());
      await tx.audit.record({
        ...auditBy(actor, meta),
        action: 'receivables.number_series.rekeyed',
        entityType: 'number_series',
        entityId: row.id,
        tenantId: e.tenantId,
        propertyId,
        before: { financialYear: step.from },
        after: { financialYear: step.to },
      });
    }
  }
}
