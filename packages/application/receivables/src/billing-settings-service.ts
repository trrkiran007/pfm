import { abort, abortable, auditBy, must, type RequestMeta } from '@propsquare/application-kernel';
import {
  changeFinancialYearStart,
  mergeBillingSettings,
  rekeyPlan,
  type BillingSettings,
} from '@propsquare/domain-receivables';
import { localDateInZone, ok, type Actor } from '@propsquare/shared-kernel';
import { auditDenialAfter, enter, versionConflict, type Entered } from './access';

import { DEFAULT_SETTINGS_DTO, type BillingSettingsDto } from './dto';
import type { NumberSeriesRow, R, ReceivablesDeps, ReceivablesTx } from './ports';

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

  /**
   * BIL-04 / OQ-73: change any settings field the patch names. Optimistic version: the defaults are read at version 1
   * and the first change creates the stored row at version 2. The start of the financial year locks once any series has
   * issued a number (OQ-68).
   */
  async update(
    actor: Actor,
    propertyId: string,
    patch: Partial<BillingSettings>,
    expectedVersion: number,
    meta: RequestMeta,
  ): R<BillingSettingsDto> {
    const e = await enter(this.d, actor, propertyId, 'billing_setup:update', meta, { type: 'billing_settings' });
    if (!e.ok) return e;

    return auditDenialAfter(this.d, actor, 'billing_setup:update', e.value, propertyId, meta, () =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const current = await tx.settings.lockGateForUpdate();
          if (current.version !== expectedVersion) abort(versionConflict());
          const next = must(mergeBillingSettings(current.settings, patch));
          const from = current.settings.financialYearStartMonth;
          const to = next.financialYearStartMonth;
          if (to !== from) {
            // OQ-68: the rows are locked before the check, so a number being taken is seen as the first use.
            const series = await tx.series.listForProperty({ forUpdate: true });
            must(changeFinancialYearStart({ from, to, anySeriesUsed: await tx.series.anyUsedInProperty() }));
            await this.rekeyUnusedSeries(tx, actor, e.value, propertyId, meta, { from, to, series });
          }
          if (!(await tx.settings.save(next, expectedVersion))) abort(versionConflict());
          await tx.audit.record({
            ...auditBy(actor, meta),
            action: 'receivables.billing_settings.updated',
            entityType: 'billing_settings',
            entityId: current.propertyId,
            tenantId: e.value.tenantId,
            propertyId,
            before: { ...current.settings },
            after: { ...next },
          });
          return ok({ ...next, version: expectedVersion + 1 });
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
    change: { from: number; to: number; series: readonly NumberSeriesRow[] },
  ): Promise<void> {
    const steps = rekeyPlan({
      today: localDateInZone(this.d.clock.now(), e.timezone),
      fromMonth: change.from,
      toMonth: change.to,
      entities: await tx.entities.listForProperty(),
      series: change.series.map((r) => ({ id: r.id, entityId: r.collectingEntityId, financialYear: r.financialYear })),
    });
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
