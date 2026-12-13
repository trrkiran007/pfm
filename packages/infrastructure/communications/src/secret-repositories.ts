import type {
  DestinationHasher,
  NewSecretMessage,
  SecretMessageClaim,
  SecretMessageRepository,
  SecretMessageTx,
  SecretMessageUnitOfWork,
} from '@propsquare/application-communications';
import { withRequestTransaction, type Pool, type PoolClient } from '@propsquare/platform';
import { createHmac } from 'node:crypto';

/**
 * I7 slice 5 (OQ-343, ADR-0005 addendum A): the keyed HMAC of a secret message's destination (hex SHA-256). The key is derived
 * from configuration in the composition root, never stored with the rows; the address itself is never stored.
 */
export class HmacDestinationHasher implements DestinationHasher {
  constructor(private readonly key: Buffer) {
    if (key.length < 32) throw new Error('the destination HMAC key must be at least 32 bytes');
  }

  hmac(value: string): string {
    return createHmac('sha256', this.key).update(value, 'utf8').digest('hex');
  }
}

/**
 * OQ-343: `communications.secret_message` under the tenant's RLS. The claim inserts the issuance, or takes the existing row of
 * (tenant, source, destination HMAC, channel) back when it failed or its lease expired; a sent row is a duplicate, a leased one
 * is busy. The row lock of the conflict serialises two concurrent claims of one issuance.
 */
class PgSecretMessageRepository implements SecretMessageRepository {
  constructor(
    private readonly c: PoolClient,
    private readonly tenantId: string,
  ) {}

  async claim(row: NewSecretMessage, now: Date, claimedUntil: Date): Promise<SecretMessageClaim> {
    const inserted = await this.c.query<{ id: string }>(
      `INSERT INTO communications.secret_message
         (id, tenant_id, property_id, source_id, purpose, channel, destination_hmac, masked_destination, template_key,
          template_version, status, attempts, claimed_until, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'sending', 1, $11, $12, $12)
       ON CONFLICT ON CONSTRAINT secret_message_once DO NOTHING
       RETURNING id`,
      [
        row.id,
        this.tenantId,
        row.propertyId,
        row.sourceId,
        row.purpose,
        row.channel,
        row.destinationHmac,
        row.maskedDestination,
        row.templateKey,
        row.templateVersion,
        claimedUntil,
        now,
      ],
    );
    if (inserted.rows[0]) return { kind: 'claimed', id: inserted.rows[0].id };
    const existing = await this.c.query<{ id: string; status: string; claimed_until: Date | null }>(
      `SELECT id, status, claimed_until FROM communications.secret_message
        WHERE tenant_id = $1 AND source_id = $2 AND destination_hmac = $3 AND channel = $4 FOR UPDATE`,
      [this.tenantId, row.sourceId, row.destinationHmac, row.channel],
    );
    const found = existing.rows[0];
    if (!found) throw new Error('the secret message claim found no row after a conflict');
    if (found.status === 'sent') return { kind: 'sent', id: found.id };
    if (found.status === 'sending' && found.claimed_until && found.claimed_until.getTime() > now.getTime())
      return { kind: 'busy', id: found.id };
    await this.c.query(
      `UPDATE communications.secret_message
          SET status = 'sending', attempts = LEAST(attempts + 1, 50), claimed_until = $2, failure_code = NULL,
              template_version = $3, masked_destination = $4, updated_at = $5, version = version + 1
        WHERE id = $1`,
      [found.id, claimedUntil, row.templateVersion, row.maskedDestination, now],
    );
    return { kind: 'claimed', id: found.id };
  }

  async markSent(id: string, providerMessageId: string | null, at: Date): Promise<void> {
    await this.c.query(
      `UPDATE communications.secret_message
          SET status = 'sent', provider_message_id = $2, claimed_until = NULL, sent_at = $3, updated_at = $3,
              version = version + 1
        WHERE id = $1 AND status = 'sending'`,
      [id, providerMessageId && providerMessageId.length <= 200 ? providerMessageId : null, at],
    );
  }

  async markFailed(id: string, code: string, at: Date): Promise<void> {
    const safe = /^[a-z0-9][a-z0-9_.-]{0,63}$/.test(code) ? code : 'send_failed';
    await this.c.query(
      `UPDATE communications.secret_message
          SET status = 'failed', failure_code = $2, claimed_until = NULL, updated_at = $3, version = version + 1
        WHERE id = $1 AND status = 'sending'`,
      [id, safe, at],
    );
  }
}

/** OQ-343: one transaction under the tenant's RLS context (ADR-0004); the command never runs inside identity's. */
export class PgSecretMessageUnitOfWork implements SecretMessageUnitOfWork {
  constructor(private readonly pool: Pool) {}

  run<T>(
    scope: { readonly tenantId: string; readonly propertyId: string | null; readonly userId: null },
    fn: (tx: SecretMessageTx) => Promise<T>,
  ): Promise<T> {
    return withRequestTransaction(
      this.pool,
      { tenantId: scope.tenantId, propertyId: scope.propertyId, userId: null },
      ({ client }) => fn({ secretMessages: new PgSecretMessageRepository(client, scope.tenantId) }),
    );
  }
}
