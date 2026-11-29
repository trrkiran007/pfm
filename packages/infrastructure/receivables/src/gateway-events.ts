import type { GatewayEventOutcome, GatewayEventRepository, GatewayEventRow } from '@propsquare/application-receivables';
import type { PoolClient } from '@propsquare/platform';

/**
 * I5 slice 4 (PAY-03, BR-PAY-02, OQ-107, NFR-13; migrations 0065 and 0067): the verified gateway events of the webhook, kept as
 * their projection (OQ-144). Each statement runs on the transaction's own connection and names the tenant and the property beside
 * RLS (ADR-0004).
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
    // BR-PAY-02 / fix m3: a verified event already stored for the credential, under the same gateway event id or the same
    // payload hash (either partial unique index), is answered as stored.
    const { rows } = await this.client.query<GatewayEventDbRow>(
      `INSERT INTO receivables.gateway_event (id, tenant_id, property_id, gateway_credential_id, gateway_event_id, event_type,
         signature_valid, payload_hash, payload, received_at, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)
       ON CONFLICT DO NOTHING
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
        WHERE tenant_id = $1 AND property_id = $2 AND gateway_credential_id = $3 AND signature_valid
          AND (gateway_event_id = $4 OR payload_hash = $5)
        ORDER BY received_at, id LIMIT 1`,
      [this.tenantId, this.propertyId, row.credentialId, row.gatewayEventId, row.payloadHash],
    );
    const found = existing.rows[0];
    if (!found) throw new Error('a stored gateway event could not be read back');
    return { row: toRow(found), inserted: false };
  }

  /** Fix m12: the event locked FOR UPDATE for its application; its processed time is read under the lock. */
  async lockForApply(id: string): Promise<GatewayEventRow | null> {
    const { rows } = await this.client.query<GatewayEventDbRow>(
      `SELECT ${COLUMNS} FROM receivables.gateway_event
        WHERE id = $1 AND tenant_id = $2 AND property_id = $3 AND signature_valid FOR UPDATE`,
      [id, this.tenantId, this.propertyId],
    );
    return rows[0] ? toRow(rows[0]) : null;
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
