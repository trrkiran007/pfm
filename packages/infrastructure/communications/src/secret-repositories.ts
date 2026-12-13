import type {
  DestinationHasher,
  SecretMessagePurgeStore,
  SharedAlertWindows,
  NewSecretMessage,
  SecretMessageClaim,
  SecretMessageRepository,
  SecretMessageTx,
  SecretMessageUnitOfWork,
} from '@propsquare/application-communications';
import { UuidV7Generator, withRequestTransaction, type Pool, type PoolClient } from '@propsquare/platform';
import { createHmac } from 'node:crypto';

/**
 * I7 slice 5 (OQ-343, ADR-0005 addendum A): the keyed HMAC of a secret message's destination (hex SHA-256). The key is derived
 * from configuration in the composition root, never stored with the rows; the address itself is never stored.
 */
/** R32 m7: the label the development/test key is derived under (defined once; ADR-0018 addendum D). */
export const SECRET_DESTINATION_HMAC_LABEL = 'propsquare/communications/secret-destination/v1';

/**
 * R32 m7: the destination HMAC key. Production (any NODE_ENV other than development or test) requires the dedicated
 * COMMUNICATIONS_DESTINATION_HMAC_KEY (base64, at least 32 bytes) and its version; development and test may derive version 1 from
 * the OTP pepper under SECRET_DESTINATION_HMAC_LABEL. The key is never logged.
 */
export function resolveDestinationHmacKey(o: {
  readonly key: string | undefined;
  readonly keyVersion?: number;
  readonly pepper: string;
  readonly nodeEnv: string | undefined;
}): { readonly key: Buffer; readonly version: number } {
  const raw = o.key?.trim();
  if (raw) {
    const key = Buffer.from(raw, 'base64');
    if (key.length < 32) throw new Error('COMMUNICATIONS_DESTINATION_HMAC_KEY must be at least 32 bytes (base64)');
    const version = o.keyVersion ?? 1;
    if (!Number.isSafeInteger(version) || version < 1 || version > 1000)
      throw new Error('COMMUNICATIONS_DESTINATION_HMAC_KEY_VERSION must be a whole number from 1 to 1000');
    return { key, version };
  }
  if (o.nodeEnv !== 'development' && o.nodeEnv !== 'test')
    throw new Error('COMMUNICATIONS_DESTINATION_HMAC_KEY is required outside development and test (R32 m7)');
  return { key: createHmac('sha256', o.pepper).update(SECRET_DESTINATION_HMAC_LABEL).digest(), version: 1 };
}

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
    private readonly hmacKeyVersion = 1,
  ) {}

  async claim(row: NewSecretMessage, now: Date, claimedUntil: Date): Promise<SecretMessageClaim> {
    const inserted = await this.c.query<{ id: string }>(
      `INSERT INTO communications.secret_message
         (id, tenant_id, property_id, source_id, purpose, channel, destination_hmac, masked_destination, template_key,
          template_version, status, attempts, claimed_until, created_at, updated_at, hmac_key_version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'sending', 1, $11, $12, $12, $13)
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
        this.hmacKeyVersion,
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

  /** R32 m8 / ADM-08: clears the destination of the tenant's rows with this HMAC (RLS scopes it to the tenant). */
  async eraseDestination(destinationHmac: string): Promise<number> {
    const r = await this.c.query(
      `UPDATE communications.secret_message
          SET destination_hmac = NULL, masked_destination = NULL, erased_at = now(), updated_at = now(), version = version + 1
        WHERE tenant_id = $1 AND destination_hmac = $2`,
      [this.tenantId, destinationHmac],
    );
    return r.rowCount ?? 0;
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
  constructor(
    private readonly pool: Pool,
    private readonly o: { readonly hmacKeyVersion?: number } = {},
  ) {}

  run<T>(
    scope: { readonly tenantId: string; readonly propertyId: string | null; readonly userId: null },
    fn: (tx: SecretMessageTx) => Promise<T>,
  ): Promise<T> {
    return withRequestTransaction(
      this.pool,
      { tenantId: scope.tenantId, propertyId: scope.propertyId, userId: null },
      ({ client }) =>
        fn({ secretMessages: new PgSecretMessageRepository(client, scope.tenantId, this.o.hmacKeyVersion ?? 1) }),
    );
  }
}

/** R32 m8: the 90-day purge through the definer function, on the ps_system pool (cross-tenant; deletes rows only). */
export class PgSecretMessagePurgeStore implements SecretMessagePurgeStore {
  constructor(
    private readonly systemPool: Pool,
    private readonly batch = 5000,
  ) {}

  async purgeBefore(cutoff: Date): Promise<number> {
    let total = 0;
    for (let i = 0; i < 100; i += 1) {
      const { rows } = await this.systemPool.query<{ n: string }>(
        `SELECT communications.purge_secret_messages($1, $2) AS n`,
        [cutoff, this.batch],
      );
      const n = Number(rows[0]?.n ?? 0);
      total += n;
      if (n < this.batch) break;
    }
    return total;
  }
}

/**
 * OQ-384 (R35): the backfill-wait alert window shared by every worker: one row per (tenant, kind) under the tenant's RLS. The
 * claim inserts it, or moves it forward once the previous window has passed; true only for the caller that did.
 */
export class PgSharedAlertWindows implements SharedAlertWindows {
  private readonly ids = new UuidV7Generator();

  constructor(private readonly pool: Pool) {}

  claim(kind: string, tenantId: string, until: Date): Promise<boolean> {
    return withRequestTransaction(this.pool, { tenantId, propertyId: null, userId: null }, async ({ client }) => {
      const r = await client.query(
        `INSERT INTO communications.alert_window (id, tenant_id, kind, claimed_until) VALUES ($1, $2, $3, $4)
         ON CONFLICT ON CONSTRAINT alert_window_once DO UPDATE
           SET claimed_until = EXCLUDED.claimed_until, updated_at = now(), version = communications.alert_window.version + 1
           WHERE communications.alert_window.claimed_until <= now()
         RETURNING id`,
        [this.ids.next(), tenantId, kind, until],
      );
      return (r.rowCount ?? 0) === 1;
    });
  }
}
