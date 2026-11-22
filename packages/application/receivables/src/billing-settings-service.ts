import { abort, abortable, auditBy, must, type RequestMeta } from '@propsquare/application-kernel';
import {
  changeFinancialYearStart,
  mergeBillingSettings,
  type BillingSettings,
} from '@propsquare/domain-receivables';
import { ok, type Actor } from '@propsquare/shared-kernel';
import { auditDenialAfter, enter, versionConflict } from './access';

import { DEFAULT_SETTINGS_DTO, type BillingSettingsDto } from './dto';
import type { R, ReceivablesDeps } from './ports';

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
   * BIL-04 / OQ-73: change any settings field the patch names. Optimistic version (0 is the defaults row, which the first
   * change creates). The start of the financial year locks once any series has issued a number (OQ-68).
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
          const anySeriesUsed = await tx.series.anyUsedInProperty();
          must(
            changeFinancialYearStart({
              from: current.settings.financialYearStartMonth,
              to: next.financialYearStartMonth,
              anySeriesUsed,
            }),
          );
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
}

