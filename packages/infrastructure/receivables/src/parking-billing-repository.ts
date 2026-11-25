import type { ParkingBillingRepository, ParkingBillingRow } from '@propsquare/application-receivables';
import type { PoolClient } from '@propsquare/platform';

/**
 * PRK-09 / OQ-76 (I4 slice 9): the parking charge terms of one property, in the receivables schema under the tenant and
 * property policies. The first change creates the row at version 2; later changes compare the version in the same statement.
 */
export class PgParkingBillingRepository implements ParkingBillingRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorId: string | null,
  ) {}

  async get(): Promise<ParkingBillingRow | null> {
    const { rows } = await this.client.query<{
      charge_head_id: string | null;
      rate_minor: string | null;
      version: number;
    }>(
      `SELECT charge_head_id::text AS charge_head_id, rate_minor::text AS rate_minor, version
         FROM receivables.parking_billing
        WHERE tenant_id = $1 AND property_id = $2 AND deleted_at IS NULL`,
      [this.tenantId, this.propertyId],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      chargeHeadId: r.charge_head_id,
      rateMinor: r.rate_minor === null ? null : BigInt(r.rate_minor),
      version: r.version,
    };
  }

  async save(
    terms: { readonly chargeHeadId: string | null; readonly rateMinor: bigint | null },
    expectedVersion: number,
    newId: string,
  ): Promise<boolean> {
    const rate = terms.rateMinor === null ? null : terms.rateMinor.toString();
    if (expectedVersion === 1) {
      // Nothing stored yet: the first change creates the row. A row a racing write created first is a refusal (no overwrite).
      const { rowCount } = await this.client.query(
        `INSERT INTO receivables.parking_billing
           (id, tenant_id, property_id, charge_head_id, rate_minor, created_at, updated_at, created_by, updated_by, version)
         VALUES ($1, $2, $3, $4, $5, now(), now(), $6, $6, 2)
         ON CONFLICT (tenant_id, property_id) DO NOTHING`,
        [newId, this.tenantId, this.propertyId, terms.chargeHeadId, rate, this.actorId],
      );
      return rowCount === 1;
    }
    const { rowCount } = await this.client.query(
      `UPDATE receivables.parking_billing
          SET charge_head_id = $4, rate_minor = $5, updated_at = now(), updated_by = $6, version = version + 1
        WHERE tenant_id = $1 AND property_id = $2 AND version = $3 AND deleted_at IS NULL`,
      [this.tenantId, this.propertyId, expectedVersion, terms.chargeHeadId, rate, this.actorId],
    );
    return rowCount === 1;
  }
}
