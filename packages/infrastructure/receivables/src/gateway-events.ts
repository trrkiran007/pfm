import type {
  GatewayEventOutcome,
  GatewayEventRepository,
  GatewayEventRow,
  WebhookCredentialResolver,
} from '@propsquare/application-receivables';
import { withTenantTransaction, type Pool, type PoolClient } from '@propsquare/platform';
import { isUuid } from '@propsquare/shared-kernel';

/**
 * I5 slice 4 (PAY-03, BR-PAY-02, OQ-107, NFR-13; migration 0065): the raw gateway events of the webhook. Each statement runs on
 * the transaction's own connection and names the tenant and the property beside RLS (ADR-0004).
 */
interface GatewayEventDbRow {
  id: string;
  gateway_credential_id: string;
  gateway_event_id: string | null;
  event_type: string | null;
  signature_valid: boolean;
  payload_hash: string;
  payload: unknown;
  received_at: Date;
  processed_at: Date | null;
  outcome: GatewayEventOutcome | null;
  needs_review: boolean;
}

const COLUMNS = `id, gateway_credential_id, gateway_event_id, event_type, signature_valid, payload_hash, payload, received_at,
  processed_at, outcome, needs_review`;

const toRow = (r: GatewayEventDbRow): GatewayEventRow => ({
  id: r.id,
  credentialId: r.gateway_credential_id,
  gatewayEventId: r.gateway_event_id,
  eventType: r.event_type,
  signatureValid: r.signature_valid,
  payloadHash: r.payload_hash,
  payload: r.payload,
  receivedAt: r.received_at,
  processedAt: r.processed_at,
  outcome: r.outcome,
  needsReview: r.needs_review,
});

export class PgGatewayEventRepository implements GatewayEventRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorId: string | null,
  ) {}

  async record(
    row: Omit<GatewayEventRow, 'processedAt' | 'outcome' | 'needsReview'>,
  ): Promise<{ readonly row: GatewayEventRow; readonly inserted: boolean }> {
    // BR-PAY-02: a verified event already stored for the credential is answered as stored (the partial unique index).
    const { rows } = await this.client.query<GatewayEventDbRow>(
      `INSERT INTO receivables.gateway_event (id, tenant_id, property_id, gateway_credential_id, gateway_event_id, event_type,
         signature_valid, payload_hash, payload, received_at, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)
       ON CONFLICT (gateway_credential_id, gateway_event_id) WHERE gateway_event_id IS NOT NULL DO NOTHING
       RETURNING ${COLUMNS}`,
      [
        row.id,
        this.tenantId,
        this.propertyId,
        row.credentialId,
        row.gatewayEventId,
        row.eventType,
        row.signatureValid,
        row.payloadHash,
        row.payload === null || row.payload === undefined ? null : JSON.stringify(row.payload),
        row.receivedAt,
        this.actorId,
      ],
    );
    if (rows[0]) return { row: toRow(rows[0]), inserted: true };
    const existing = await this.client.query<GatewayEventDbRow>(
      `SELECT ${COLUMNS} FROM receivables.gateway_event
        WHERE tenant_id = $1 AND property_id = $2 AND gateway_credential_id = $3 AND gateway_event_id = $4`,
      [this.tenantId, this.propertyId, row.credentialId, row.gatewayEventId],
    );
    const found = existing.rows[0];
    if (!found) throw new Error('a stored gateway event could not be read back');
    return { row: toRow(found), inserted: false };
  }

  async markProcessed(
    id: string,
    result: { readonly outcome: GatewayEventOutcome; readonly needsReview: boolean; readonly processedAt: Date },
  ): Promise<boolean> {
    const { rowCount } = await this.client.query(
      `UPDATE receivables.gateway_event
          SET processed_at = $4, outcome = $5, needs_review = $6, version = version + 1, updated_at = now(), updated_by = $7
        WHERE id = $1 AND tenant_id = $2 AND property_id = $3 AND processed_at IS NULL`,
      [id, this.tenantId, this.propertyId, result.processedAt, result.outcome, result.needsReview, this.actorId],
    );
    return rowCount === 1;
  }
}

/** The tenants the resolver may look in: the scheduler's tenant directory (ps_system, tenant ids only, migration 0024). */
export interface TenantIdSource {
  activeTenantIds(): Promise<readonly string[]>;
}

/**
 * PAY-03 / NFR-08 / ADR-0016: the webhook's tenant resolution with no new cross-tenant grant. The only cross-tenant read is the
 * existing ps_system enumeration of tenant ids (migration 0024, ids and status only); the credential is then looked up as ps_app
 * in each tenant's own RLS transaction, its tenant named explicitly, until the tenant that owns it is found. Only the tenant, the
 * property and the collecting entity of the credential leave this adapter. Tenants are probed one at a time, in id order.
 */
export class TenantScanCredentialResolver implements WebhookCredentialResolver {
  constructor(
    private readonly tenants: TenantIdSource,
    private readonly appPool: Pool,
  ) {}

  async resolve(
    credentialId: string,
  ): Promise<{ readonly tenantId: string; readonly propertyId: string; readonly collectingEntityId: string } | null> {
    if (!isUuid(credentialId)) return null;
    for (const tenantId of await this.tenants.activeTenantIds()) {
      const found = await this.probe(tenantId, credentialId);
      if (found) return found;
    }
    return null;
  }

  private probe(tenantId: string, credentialId: string) {
    // CLAUDE.md section 6: a ps_app transaction whose RLS context names the tenant (property unset), bound values only.
    return withTenantTransaction(this.appPool, { tenantId }, async ({ client }) => {
      const { rows } = await client.query<{ tenant_id: string; property_id: string; collecting_entity_id: string }>(
        `SELECT tenant_id, property_id, collecting_entity_id FROM receivables.gateway_credential
          WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL`,
        [credentialId, tenantId],
      );
      const r = rows[0];
      return r
        ? { tenantId: r.tenant_id, propertyId: r.property_id, collectingEntityId: r.collecting_entity_id }
        : null;
    });
  }
}
