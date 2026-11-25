import { abort, abortable, appError, AppErrorCodes, auditBy, type RequestMeta } from '@propsquare/application-kernel';
import { domainError, err, ok, type Actor } from '@propsquare/shared-kernel';
import { auditDenialAfter, enter, versionConflict } from './access';
import type { R, ReceivablesDeps } from './ports';

/** PRK-09 / OQ-76: the parking charge of the property as the API shows it (integer paise; null while nothing is configured). */
export interface ParkingBillingView {
  readonly chargeHeadId: string | null;
  readonly rateMinor: number | null;
  readonly version: number;
}

/** The largest paise amount a JSON number carries exactly (BR-MNY-01). */
const MAX_RATE_MINOR = Number.MAX_SAFE_INTEGER;

const invalid = (field: string, message: string) =>
  err(domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [{ field, message }]));

/**
 * PRK-09 / OQ-76: the parking charge terms of a property (one charge head and one rate per allotted space per cycle). Read and
 * change need the flag `prk.billing` (404 FEATURE_DISABLED when off, Q-12); the change is version-checked and audited.
 */
export class ParkingBillingService {
  constructor(private readonly d: ReceivablesDeps) {}

  async get(actor: Actor, propertyId: string, meta: RequestMeta): R<ParkingBillingView> {
    const e = await enter(this.d, actor, propertyId, 'billing_setup:read', meta, { type: 'billing_settings' });
    if (!e.ok) return e;
    if (!(await this.d.flags.isEnabled(e.value.tenantId, 'prk.billing')))
      return err(appError(AppErrorCodes.FEATURE_DISABLED, 'This setting is not enabled', [{ field: 'parking' }]));
    return this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
      const stored = await tx.parkingBilling.get();
      return ok(view(stored));
    });
  }

  async update(
    actor: Actor,
    propertyId: string,
    patch: { readonly chargeHeadId?: string | null; readonly rateMinor?: number | null },
    expectedVersion: number,
    meta: RequestMeta,
  ): R<ParkingBillingView> {
    const e = await enter(this.d, actor, propertyId, 'billing_setup:update', meta, { type: 'billing_settings' });
    if (!e.ok) return e;
    if (!(await this.d.flags.isEnabled(e.value.tenantId, 'prk.billing')))
      return err(appError(AppErrorCodes.FEATURE_DISABLED, 'This setting is not enabled', [{ field: 'parking' }]));
    if (patch.chargeHeadId === undefined && patch.rateMinor === undefined)
      return err(
        domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [
          { field: 'body', message: 'nothing to change' },
        ]),
      );
    if (patch.rateMinor !== undefined && patch.rateMinor !== null) {
      if (!Number.isInteger(patch.rateMinor) || patch.rateMinor < 0 || patch.rateMinor > MAX_RATE_MINOR)
        return invalid('rateMinor', 'must be a whole number of paise from 0 to 2^53-1');
    }
    const tenantId = e.value.tenantId;
    return auditDenialAfter(this.d, actor, 'billing_setup:update', e.value, propertyId, meta, () =>
      abortable(() =>
        this.d.uow.run({ tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const stored = await tx.parkingBilling.get();
          const current = view(stored);
          if (current.version !== expectedVersion) abort(versionConflict());
          const chargeHeadId = patch.chargeHeadId === undefined ? current.chargeHeadId : patch.chargeHeadId;
          const rateMinor = patch.rateMinor === undefined ? current.rateMinor : patch.rateMinor;
          if (chargeHeadId !== null) {
            // A charge head of this property, live (a head of another property or a deleted one is not a valid choice).
            if (!(await tx.chargeHeads.get(chargeHeadId)))
              abort(
                domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [
                  { field: 'chargeHeadId', message: 'must name a charge head of this property' },
                ]),
              );
          }
          const next = { chargeHeadId, rateMinor: rateMinor === null ? null : BigInt(rateMinor) };
          if (!(await tx.parkingBilling.save(next, expectedVersion, this.d.ids.next()))) abort(versionConflict());
          await tx.audit.record({
            ...auditBy(actor, meta),
            action: 'receivables.parking_billing.updated',
            entityType: 'parking_billing',
            entityId: propertyId,
            tenantId,
            propertyId,
            before: { chargeHeadId: current.chargeHeadId, rateMinor: current.rateMinor },
            after: { chargeHeadId, rateMinor },
          });
          return ok({ chargeHeadId, rateMinor, version: expectedVersion + 1 });
        }),
      ),
    );
  }
}

const view = (
  stored: { chargeHeadId: string | null; rateMinor: bigint | null; version: number } | null,
): ParkingBillingView =>
  stored
    ? {
        chargeHeadId: stored.chargeHeadId,
        rateMinor: stored.rateMinor === null ? null : Number(stored.rateMinor),
        version: stored.version,
      }
    : { chargeHeadId: null, rateMinor: null, version: 1 };
