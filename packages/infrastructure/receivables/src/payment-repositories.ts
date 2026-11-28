import type {
  GatewayCredentialRepository,
  GatewayCredentialRow,
  PaymentSettingsRecord,
  PaymentSettingsRepository,
} from '@propsquare/application-receivables';
import {
  CONVENIENCE_FEE_METHODS,
  DEFAULT_CONVENIENCE_FEES,
  type ConvenienceFeeRule,
  type ConvenienceFees,
  type PaymentSettings,
} from '@propsquare/domain-receivables';
import type { PoolClient } from '@propsquare/platform';

/**
 * PAY-02 / BR-PAY-06 / BR-PAY-07 / OQ-103 (I5 slice 1): the payment settings are columns of the property's billing row
 * (migration 0045), so they share its version. The row is created by the posting gate (`lockGateForUpdate`) before a change.
 */
export class PgPaymentSettingsRepository implements PaymentSettingsRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorId: string | null,
  ) {}

  async get(): Promise<PaymentSettingsRecord | null> {
    const { rows } = await this.client.query<{
      partial_payments_enabled: boolean;
      partial_minimum_minor: string | null;
      credit_on_receipt: boolean;
      front_desk_cash_limit_minor: string;
      backdate_limit_days: number;
      bounce_charge_head_id: string | null;
      bounce_charge_minor: string | null;
      online_order_validity_minutes: number;
      version: number;
    }>(
      `SELECT partial_payments_enabled, partial_minimum_minor::text AS partial_minimum_minor, credit_on_receipt,
              front_desk_cash_limit_minor::text AS front_desk_cash_limit_minor, backdate_limit_days,
              bounce_charge_head_id::text AS bounce_charge_head_id, bounce_charge_minor::text AS bounce_charge_minor,
              online_order_validity_minutes, version
         FROM receivables.property_billing
        WHERE tenant_id = $1 AND property_id = $2 AND deleted_at IS NULL`,
      [this.tenantId, this.propertyId],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      version: r.version,
      settings: {
        partialPaymentsEnabled: r.partial_payments_enabled,
        partialMinimumMinor: r.partial_minimum_minor === null ? null : BigInt(r.partial_minimum_minor),
        creditOnReceipt: r.credit_on_receipt,
        frontDeskCashLimitMinor: BigInt(r.front_desk_cash_limit_minor),
        backdateLimitDays: r.backdate_limit_days,
        bounceChargeHeadId: r.bounce_charge_head_id,
        bounceChargeMinor: r.bounce_charge_minor === null ? null : BigInt(r.bounce_charge_minor),
        // OQ-150 (migration 0069): the online order validity window.
        onlineOrderValidityMinutes: r.online_order_validity_minutes,
      },
    };
  }

  /** I5 slice 4 fix (OQ-141, migration 0069): the stored validity of an online order in minutes, or null with no billing row. */
  async onlineOrderValidityMinutes(): Promise<number | null> {
    const { rows } = await this.client.query<{ m: number }>(
      `SELECT online_order_validity_minutes AS m FROM receivables.property_billing
        WHERE tenant_id = $1 AND property_id = $2 AND deleted_at IS NULL`,
      [this.tenantId, this.propertyId],
    );
    return rows[0] ? rows[0].m : null;
  }

  /**
   * I5 slice 9 (PAY-09, migration 0080): the fee rules of the billing row (JSON: method -> bearer, fixed paise as digits, basis
   * points); a method not stored reads as absorbed. Null with no billing row.
   */
  async convenienceFees(): Promise<{ readonly fees: ConvenienceFees; readonly version: number } | null> {
    const { rows } = await this.client.query<{ fees: Record<string, StoredFeeRule>; version: number }>(
      `SELECT convenience_fees AS fees, version FROM receivables.property_billing
        WHERE tenant_id = $1 AND property_id = $2 AND deleted_at IS NULL`,
      [this.tenantId, this.propertyId],
    );
    const r = rows[0];
    if (!r) return null;
    const fees = Object.fromEntries(
      CONVENIENCE_FEE_METHODS.map((method) => {
        const stored = r.fees[method];
        const rule: ConvenienceFeeRule = stored
          ? { bearer: stored.bearer, fixedMinor: BigInt(stored.fixedMinor), percentBp: stored.percentBp }
          : DEFAULT_CONVENIENCE_FEES[method];
        return [method, rule];
      }),
    ) as Record<(typeof CONVENIENCE_FEE_METHODS)[number], ConvenienceFeeRule>;
    return { fees, version: r.version };
  }

  /** I5 slice 9 (PAY-09): the fee rules written at `expectedVersion` (the billing row's shared version), bumping it. */
  async saveConvenienceFees(fees: ConvenienceFees, expectedVersion: number): Promise<boolean> {
    const stored = Object.fromEntries(
      CONVENIENCE_FEE_METHODS.map((method) => [
        method,
        {
          bearer: fees[method].bearer,
          fixedMinor: fees[method].fixedMinor.toString(),
          percentBp: fees[method].percentBp,
        },
      ]),
    );
    const { rowCount } = await this.client.query(
      `UPDATE receivables.property_billing
          SET convenience_fees = $4, updated_at = now(), updated_by = $5, version = version + 1
        WHERE tenant_id = $1 AND property_id = $2 AND version = $3 AND deleted_at IS NULL`,
      [this.tenantId, this.propertyId, expectedVersion, JSON.stringify(stored), this.actorId],
    );
    return rowCount === 1;
  }

  /** I5 slice 9 fix (PAY-11, R6, migration 0086): the settlement lag of the billing row, or null with no billing row. */
  async settlementLagDays(): Promise<{ readonly days: number; readonly version: number } | null> {
    const { rows } = await this.client.query<{ days: number; version: number }>(
      `SELECT settlement_lag_days AS days, version FROM receivables.property_billing
        WHERE tenant_id = $1 AND property_id = $2 AND deleted_at IS NULL`,
      [this.tenantId, this.propertyId],
    );
    return rows[0] ? { days: rows[0].days, version: rows[0].version } : null;
  }

  /** R6: the lag written at `expectedVersion` (the billing row's shared version), bumping it. */
  async saveSettlementLagDays(days: number, expectedVersion: number): Promise<boolean> {
    const { rowCount } = await this.client.query(
      `UPDATE receivables.property_billing
          SET settlement_lag_days = $4, updated_at = now(), updated_by = $5, version = version + 1
        WHERE tenant_id = $1 AND property_id = $2 AND version = $3 AND deleted_at IS NULL`,
      [this.tenantId, this.propertyId, expectedVersion, days, this.actorId],
    );
    return rowCount === 1;
  }

  async save(settings: PaymentSettings, expectedVersion: number): Promise<boolean> {
    const { rowCount } = await this.client.query(
      `UPDATE receivables.property_billing
          SET partial_payments_enabled = $4, partial_minimum_minor = $5, credit_on_receipt = $6,
              front_desk_cash_limit_minor = $7, backdate_limit_days = $8, bounce_charge_head_id = $9,
              bounce_charge_minor = $10, online_order_validity_minutes = $12, updated_at = now(), updated_by = $11,
              version = version + 1
        WHERE tenant_id = $1 AND property_id = $2 AND version = $3 AND deleted_at IS NULL`,
      [
        this.tenantId,
        this.propertyId,
        expectedVersion,
        settings.partialPaymentsEnabled,
        settings.partialMinimumMinor === null ? null : String(settings.partialMinimumMinor),
        settings.creditOnReceipt,
        String(settings.frontDeskCashLimitMinor),
        settings.backdateLimitDays,
        settings.bounceChargeHeadId,
        settings.bounceChargeMinor === null ? null : String(settings.bounceChargeMinor),
        this.actorId,
        settings.onlineOrderValidityMinutes,
      ],
    );
    return rowCount === 1;
  }
}

interface StoredFeeRule {
  readonly bearer: ConvenienceFeeRule['bearer'];
  readonly fixedMinor: string;
  readonly percentBp: number;
}

interface CredentialDbRow {
  id: string;
  tenant_id: string;
  collecting_entity_id: string;
  provider: 'razorpay';
  key_id: string;
  kek_version: number;
  wrapped_dek: Buffer;
  key_secret_sealed: Buffer;
  webhook_secret_sealed: Buffer;
  status: 'live' | 'replaced';
  replaced_by: string | null;
  updated_at: Date;
  version: number;
}

const toRow = (r: CredentialDbRow): GatewayCredentialRow => ({
  id: r.id,
  tenantId: r.tenant_id,
  collectingEntityId: r.collecting_entity_id,
  provider: r.provider,
  keyId: r.key_id,
  kekVersion: r.kek_version,
  wrappedDek: new Uint8Array(r.wrapped_dek),
  keySecretSealed: new Uint8Array(r.key_secret_sealed),
  webhookSecretSealed: new Uint8Array(r.webhook_secret_sealed),
  status: r.status,
  replacedBy: r.replaced_by,
  updatedAt: r.updated_at,
  version: r.version,
});

const COLUMNS = `id, tenant_id, collecting_entity_id, provider, key_id, kek_version, wrapped_dek, key_secret_sealed,
  webhook_secret_sealed, status, replaced_by, updated_at, version`;

/**
 * I5 slice 4 fix (OQ-143, ADR-0016): a credential of the tenant by id, on a connection whose RLS context names that tenant (property
 * unset): the webhook's one lookup. Whatever its status (a replaced credential keeps verifying its own orders, OQ-115).
 */
export async function credentialInTenant(
  client: PoolClient,
  tenantId: string,
  credentialId: string,
): Promise<{ readonly propertyId: string; readonly credential: GatewayCredentialRow } | null> {
  const { rows } = await client.query<CredentialDbRow & { property_id: string }>(
    `SELECT property_id, ${COLUMNS} FROM receivables.gateway_credential
      WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL`,
    [tenantId, credentialId],
  );
  const r = rows[0];
  return r ? { propertyId: r.property_id, credential: toRow(r) } : null;
}

/** PAY-08 (I5 slice 1): the gateway credentials of the property, in the receivables schema under the tenant and property policies. */
export class PgGatewayCredentialRepository implements GatewayCredentialRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorId: string | null,
  ) {}

  async liveFor(collectingEntityId: string, opts: { forUpdate?: boolean } = {}): Promise<GatewayCredentialRow | null> {
    const { rows } = await this.client.query<CredentialDbRow>(
      `SELECT ${COLUMNS} FROM receivables.gateway_credential
        WHERE tenant_id = $1 AND property_id = $2 AND collecting_entity_id = $3 AND status = 'live' AND deleted_at IS NULL
        ${opts.forUpdate ? 'FOR UPDATE' : ''}`,
      [this.tenantId, this.propertyId, collectingEntityId],
    );
    return rows[0] ? toRow(rows[0]) : null;
  }

  async get(id: string): Promise<GatewayCredentialRow | null> {
    const { rows } = await this.client.query<CredentialDbRow>(
      `SELECT ${COLUMNS} FROM receivables.gateway_credential
        WHERE tenant_id = $1 AND property_id = $2 AND id = $3 AND deleted_at IS NULL`,
      [this.tenantId, this.propertyId, id],
    );
    return rows[0] ? toRow(rows[0]) : null;
  }

  async insertLive(row: Omit<GatewayCredentialRow, 'status' | 'replacedBy' | 'updatedAt' | 'version'>): Promise<void> {
    await this.client.query(
      `INSERT INTO receivables.gateway_credential
         (id, tenant_id, property_id, collecting_entity_id, provider, key_id, kek_version, wrapped_dek,
          key_secret_sealed, webhook_secret_sealed, status, created_at, updated_at, created_by, updated_by, version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'live', now(), now(), $11, $11, 1)`,
      [
        row.id,
        this.tenantId,
        this.propertyId,
        row.collectingEntityId,
        row.provider,
        row.keyId,
        row.kekVersion,
        Buffer.from(row.wrappedDek),
        Buffer.from(row.keySecretSealed),
        Buffer.from(row.webhookSecretSealed),
        this.actorId,
      ],
    );
  }

  async markReplaced(id: string, replacedBy: string, expectedVersion: number): Promise<boolean> {
    const { rowCount } = await this.client.query(
      `UPDATE receivables.gateway_credential
          SET status = 'replaced', replaced_by = $4, updated_at = now(), updated_by = $5, version = version + 1
        WHERE tenant_id = $1 AND property_id = $2 AND id = $3 AND version = $6 AND status = 'live' AND deleted_at IS NULL`,
      [this.tenantId, this.propertyId, id, replacedBy, this.actorId, expectedVersion],
    );
    return rowCount === 1;
  }
}
