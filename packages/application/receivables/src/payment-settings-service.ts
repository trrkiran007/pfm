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
  mergePaymentSettings,
  DEFAULT_PAYMENT_SETTINGS,
  ReceivablesErrorCodes,
  type PaymentSettings,
} from '@propsquare/domain-receivables';
import { domainError, err, localDateInZone, ok, type Actor, type DomainError } from '@propsquare/shared-kernel';
import { auditDenialAfter, enter, versionConflict } from './access';
import { resolveIssuer } from './posting-plan';
import type { R, ReceivablesDeps } from './ports';

/** PAY-02 / BR-PAY-06 / BR-PAY-07 / OQ-103: the payment settings of a property with the version that guards their change. */
export interface PaymentSettingsView extends PaymentSettings {
  readonly version: number;
}

const invalid = (field: string, message: string): DomainError =>
  domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [{ field, message }]);

/**
 * PAY-02, BR-PAY-06/07, OQ-103: the payment settings. Reads answer the defaults at version 1 until a change is saved. A change
 * takes the posting gate first (it creates the property's billing row when absent), then checks the version, then validates the
 * whole result (a bounce charge head must be a charge head of the property). The row's version is shared with the billing
 * settings (one row per property).
 */
export class PaymentSettingsService {
  constructor(private readonly d: ReceivablesDeps) {}

  async get(actor: Actor, propertyId: string, meta: RequestMeta): R<PaymentSettingsView> {
    const e = await enter(this.d, actor, propertyId, 'payment_settings:read', meta, { type: 'payment_settings' });
    if (!e.ok) return e;
    return this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
      const stored = await tx.paymentSettings.get();
      if (!stored) return ok({ ...DEFAULT_PAYMENT_SETTINGS, version: 1 });
      return ok({ ...stored.settings, version: stored.version });
    });
  }

  async update(
    actor: Actor,
    propertyId: string,
    patch: Partial<PaymentSettings>,
    expectedVersion: number,
    meta: RequestMeta,
  ): R<PaymentSettingsView> {
    const e = await enter(this.d, actor, propertyId, 'payment_settings:update', meta, { type: 'payment_settings' });
    if (!e.ok) return e;
    // A PATCH that names no setting is refused before anything is written (no version bump, no audit row).
    if (Object.values(patch).every((v) => v === undefined)) return err(invalid('body', 'nothing to change'));
    return auditDenialAfter(this.d, actor, 'payment_settings:update', e.value, propertyId, meta, () =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const gate = await tx.settings.lockGateForUpdate();
          if (gate.version !== expectedVersion) abort(versionConflict());
          const stored = await tx.paymentSettings.get();
          const current = stored?.settings ?? DEFAULT_PAYMENT_SETTINGS;
          const next = must(mergePaymentSettings(current, patch));
          if (next.bounceChargeHeadId !== null && next.bounceChargeHeadId !== current.bounceChargeHeadId) {
            const head = await tx.chargeHeads.get(next.bounceChargeHeadId);
            if (!head)
              abort(
                appError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [
                  { field: 'bounceChargeHeadId', message: 'is not a charge head of this property' },
                ]),
              );
            // OQ-127 / OQ-70: a taxed bounce charge needs the issuing entity's tax registration, or the charge could never
            // be posted at a bounce. Checked against the entity in force today (none yet: nothing can post, so no refusal).
            if (head.taxRateBp > 0) {
              const today = localDateInZone(this.d.clock.now(), e.value.timezone);
              const entities = await tx.entities.listForProperty();
              const issuer = resolveIssuer(
                entities.map((x) => ({
                  id: x.id,
                  effectiveFrom: x.effectiveFrom,
                  effectiveTo: x.effectiveTo,
                  cancelled: x.cancelledAt !== null,
                })),
                today,
                today,
              );
              const entity = issuer.ok ? entities.find((x) => x.id === issuer.value.id) : undefined;
              if (entity && entity.taxRegistration === null)
                abort(
                  domainError(
                    ReceivablesErrorCodes.TAX_REGISTRATION_REQUIRED,
                    'A taxed bounce charge head needs the collecting entity’s tax registration (OQ-127, OQ-70)',
                    [{ field: 'bounceChargeHeadId' }],
                  ),
                );
            }
          }
          if (!(await tx.paymentSettings.save(next, expectedVersion))) abort(versionConflict());
          await tx.audit.record({
            ...auditBy(actor, meta),
            action: 'receivables.payment_settings.updated',
            entityType: 'payment_settings',
            entityId: propertyId,
            tenantId: e.value.tenantId,
            propertyId,
            before: { ...current },
            after: { ...next },
          });
          return ok({ ...next, version: expectedVersion + 1 });
        }),
      ),
    );
  }
}
