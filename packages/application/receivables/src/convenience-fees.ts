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
  CONVENIENCE_FEE_METHODS,
  DEFAULT_CONVENIENCE_FEES,
  mergeConvenienceFees,
  type ConvenienceFeeBearer,
  type ConvenienceFeeMethod,
  type ConvenienceFees,
} from '@propsquare/domain-receivables';
import { domainError, err, localDateInZone, ok, type Actor, type LocalDate } from '@propsquare/shared-kernel';
import { auditDenialAfter, enter, versionConflict } from './access';
import { toMinor } from './dto';
import type { R, ReceivablesDeps } from './ports';

/** PAY-09: one method's rule as the API shows it (integer paise as a number, API convention). */
export interface ConvenienceFeeRuleDto {
  readonly bearer: ConvenienceFeeBearer;
  readonly fixedMinor: number;
  readonly percentBp: number;
}

/** PAY-09: the convenience fee rules of a property with the billing row's version they share with the payment settings. */
export interface ConvenienceFeesDto {
  readonly rules: Readonly<Record<ConvenienceFeeMethod, ConvenienceFeeRuleDto>>;
  readonly version: number;
}

/** A patch: the methods named are replaced whole; the others keep their rule. */
export type ConvenienceFeesPatch = Readonly<Record<string, unknown>>;

/**
 * PAY-09 / PAY-10 / OQ-08: the convenience fees payers bore on the online payments captured on one property-local day, as their own
 * line beside the daily collection summary (never inside collected: the fee is not allocated or advance).
 */
export interface DailyConvenienceFeesDto {
  readonly propertyId: string;
  readonly date: string;
  readonly timezone: string;
  readonly currency: 'INR';
  readonly convenienceFees: { readonly count: number; readonly amountMinor: number };
}

const disabled = () =>
  err(appError(AppErrorCodes.FEATURE_DISABLED, 'This setting is not enabled', [{ field: 'convenienceFees' }]));

export function convenienceFeesDto(fees: ConvenienceFees, version: number): ConvenienceFeesDto {
  const rules = Object.fromEntries(
    CONVENIENCE_FEE_METHODS.map((m) => [
      m,
      { bearer: fees[m].bearer, fixedMinor: toMinor(fees[m].fixedMinor), percentBp: fees[m].percentBp },
    ]),
  ) as Record<ConvenienceFeeMethod, ConvenienceFeeRuleDto>;
  return { rules, version };
}

/** The API sends paise as a safe integer; the domain takes bigint (a number left as it is is refused by the domain). */
function toDomainPatch(patch: ConvenienceFeesPatch): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [method, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const rule = value as Record<string, unknown>;
      const fixed = rule.fixedMinor;
      out[method] = {
        ...rule,
        fixedMinor: typeof fixed === 'number' && Number.isSafeInteger(fixed) ? BigInt(fixed) : fixed,
      };
    } else out[method] = value;
  }
  return out;
}

/**
 * I5 slice 9 (PAY-09, OQ-08, Q-12): the convenience fee settings of a property, per online payment method, behind the flag
 * `pay.convenience_fee` (404 FEATURE_DISABLED when off, as PRK-09). Stored as a column of the property's billing row, so a change
 * checks and bumps the version the payment and billing settings share (409 VERSION_CONFLICT on a stale one; a form refetches
 * both, OQ-110). Read by the payment settings readers; changed by tenant admin and property manager (OQ-110). Audited.
 */
export class ConvenienceFeeService {
  constructor(private readonly d: ReceivablesDeps) {}

  async get(actor: Actor, propertyId: string, meta: RequestMeta): R<ConvenienceFeesDto> {
    const e = await enter(this.d, actor, propertyId, 'payment_settings:read', meta, { type: 'payment_settings' });
    if (!e.ok) return e;
    if (!(await this.d.flags.isEnabled(e.value.tenantId, 'pay.convenience_fee'))) return disabled();
    return this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
      const stored = await tx.paymentSettings.convenienceFees();
      return ok(convenienceFeesDto(stored?.fees ?? DEFAULT_CONVENIENCE_FEES, stored?.version ?? 1));
    });
  }

  async update(
    actor: Actor,
    propertyId: string,
    patch: ConvenienceFeesPatch,
    expectedVersion: number,
    meta: RequestMeta,
  ): R<ConvenienceFeesDto> {
    const e = await enter(this.d, actor, propertyId, 'payment_settings:update', meta, { type: 'payment_settings' });
    if (!e.ok) return e;
    if (!(await this.d.flags.isEnabled(e.value.tenantId, 'pay.convenience_fee'))) return disabled();
    if (Object.values(patch).every((v) => v === undefined))
      return err(
        domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [
          { field: 'rules', message: 'nothing to change' },
        ]),
      );
    // Validated against the defaults first, so a malformed rule is refused before any transaction opens.
    const shape = mergeConvenienceFees(DEFAULT_CONVENIENCE_FEES, toDomainPatch(patch));
    if (!shape.ok) return shape;
    return auditDenialAfter(this.d, actor, 'payment_settings:update', e.value, propertyId, meta, () =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          // The posting gate first (it creates the billing row when absent), then the shared version (ADR-0015).
          const gate = await tx.settings.lockGateForUpdate();
          if (gate.version !== expectedVersion) abort(versionConflict());
          const current = (await tx.paymentSettings.convenienceFees())?.fees ?? DEFAULT_CONVENIENCE_FEES;
          const next = must(mergeConvenienceFees(current, toDomainPatch(patch)));
          if (!(await tx.paymentSettings.saveConvenienceFees(next, expectedVersion))) abort(versionConflict());
          await tx.audit.record({
            ...auditBy(actor, meta),
            action: 'receivables.convenience_fees.updated',
            entityType: 'payment_settings',
            entityId: propertyId,
            tenantId: e.value.tenantId,
            propertyId,
            before: { ...convenienceFeesDto(current, expectedVersion).rules },
            after: { ...convenienceFeesDto(next, expectedVersion + 1).rules },
          });
          return ok(convenienceFeesDto(next, expectedVersion + 1));
        }),
      ),
    );
  }
  /**
   * PAY-09 / PAY-10 / OQ-08: the day's fee line (today in the property zone when no date is given, BR-MNY-06), behind the flag.
   * Read by the unrestricted readers of the daily collection summary (front desk records no online payment, so it is refused).
   */
  async dayFees(
    actor: Actor,
    propertyId: string,
    query: { readonly date?: LocalDate | undefined },
    meta: RequestMeta,
  ): R<DailyConvenienceFeesDto> {
    const e = await enter(this.d, actor, propertyId, 'collections:read', meta, { type: 'collections' });
    if (!e.ok) return e;
    if (!(await this.d.flags.isEnabled(e.value.tenantId, 'pay.convenience_fee'))) return disabled();
    const timezone = e.value.timezone;
    const date = query.date ?? localDateInZone(this.d.clock.now(), timezone);
    const fees = await this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, (tx) =>
      tx.collections.dayConvenienceFees
        ? tx.collections.dayConvenienceFees(date, timezone)
        : Promise.resolve({ count: 0, amountMinor: 0n }),
    );
    return ok({
      propertyId,
      date,
      timezone,
      currency: 'INR',
      convenienceFees: { count: fees.count, amountMinor: toMinor(fees.amountMinor) },
    });
  }
}
