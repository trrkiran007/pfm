import type {
  CallbackOutcome,
  CallbackScope,
  CallbackScopeResolver,
  CommunicationsOpsSettings,
  OpsThresholds,
  ProviderCallbackRepository,
  ProviderCallbackRow,
  RematchCandidate,
  StoredProviderCallback,
  UnmatchedCallbackStore,
} from '@propsquare/application-communications';
import {
  DEFAULT_BACKFILL_WAIT_ALERT_MINUTES,
  DEFAULT_UNMATCHED_GRACE_MINUTES,
  callbackChannelOf,
  isCallbackProvider,
  type CallbackProvider,
  type CallbackStatus,
} from '@propsquare/domain-communications';
import { withRequestTransaction, type Pool, type PoolClient } from '@propsquare/platform';

/**
 * I7 slice 4 (COM-07, ADR-0018 "Webhooks", ADR-0016 pattern, NFR-08): the adapters of provider callbacks. Migration 0124 is
 * authoritative. Matched callbacks are read and written in the caller's tenant transaction (RLS); the tenant lookup, the unmatched
 * store, the re-match and the grace alert go through the SECURITY DEFINER functions only, from tenantless runtime transactions
 * (the runtime role itself reads no message and no unmatched row there).
 */

const COLUMNS = `id, property_id, provider, event_key, message_id, client_reference, provider_message_id, status, error_code,
  provider_at, body_hash, received_at, processed_at, outcome`;

interface CallbackDbRow {
  id: string;
  property_id: string | null;
  provider: CallbackProvider;
  event_key: string;
  message_id: string | null;
  client_reference: string | null;
  provider_message_id: string | null;
  status: CallbackStatus;
  error_code: string | null;
  provider_at: Date | null;
  body_hash: string;
  received_at: Date;
  processed_at: Date | null;
  outcome: CallbackOutcome | null;
}

const toCallback = (r: CallbackDbRow): StoredProviderCallback => ({
  id: r.id,
  propertyId: r.property_id,
  provider: r.provider,
  eventKey: r.event_key,
  messageId: r.message_id,
  clientReference: r.client_reference,
  providerMessageId: r.provider_message_id,
  status: r.status,
  errorCode: r.error_code,
  providerAt: r.provider_at,
  bodyHash: r.body_hash,
  receivedAt: r.received_at,
  processedAt: r.processed_at,
  outcome: r.outcome,
});

export class PgProviderCallbackRepository implements ProviderCallbackRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly now: () => Date,
  ) {}

  async insert(row: ProviderCallbackRow & { propertyId: string | null; messageId: string }): Promise<boolean> {
    const { rowCount } = await this.client.query(
      `INSERT INTO communications.provider_callback
         (id, tenant_id, property_id, provider, event_key, message_id, client_reference, provider_message_id, status,
          error_code, provider_at, body_hash, received_at, matched_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13, $13, $13)
       ON CONFLICT (provider, event_key) DO NOTHING`,
      [
        row.id,
        this.tenantId,
        row.propertyId,
        row.provider,
        row.eventKey,
        row.messageId,
        row.clientReference,
        row.providerMessageId,
        row.status,
        row.errorCode,
        row.providerAt,
        row.bodyHash,
        row.receivedAt,
      ],
    );
    return (rowCount ?? 0) === 1;
  }

  async get(id: string): Promise<StoredProviderCallback | null> {
    const { rows } = await this.client.query<CallbackDbRow>(
      `SELECT ${COLUMNS} FROM communications.provider_callback WHERE id = $1`,
      [id],
    );
    return rows[0] ? toCallback(rows[0]) : null;
  }

  async lock(id: string): Promise<StoredProviderCallback | null> {
    const { rows } = await this.client.query<CallbackDbRow>(
      `SELECT ${COLUMNS} FROM communications.provider_callback WHERE id = $1 FOR UPDATE`,
      [id],
    );
    return rows[0] ? toCallback(rows[0]) : null;
  }

  async pendingOf(messageId: string): Promise<StoredProviderCallback[]> {
    const { rows } = await this.client.query<CallbackDbRow>(
      `SELECT ${COLUMNS} FROM communications.provider_callback
        WHERE message_id = $1 AND processed_at IS NULL ORDER BY id FOR UPDATE`,
      [messageId],
    );
    return rows.map(toCallback);
  }

  async markProcessed(id: string, outcome: CallbackOutcome, at: Date): Promise<void> {
    await this.client.query(
      `UPDATE communications.provider_callback
          SET processed_at = $2, outcome = $3, version = version + 1, updated_at = $4
        WHERE id = $1 AND processed_at IS NULL`,
      [id, at, outcome, this.now()],
    );
  }

  async matchUnmatched(provider: CallbackProvider, providerMessageId: string, messageId: string): Promise<string[]> {
    // R28 M1: the provider-id lock the webhook holds around its lookup and unmatched record (taken before the re-match).
    await lockProviderId(this.client, provider, providerMessageId);
    const { rows } = await this.client.query<{ id: string }>(
      `SELECT communications.match_unmatched_callbacks($1, $2, $3) AS id`,
      [provider, providerMessageId, messageId],
    );
    return rows.map((r) => r.id);
  }
}

/**
 * R28 M1: the transaction-scoped advisory lock of one provider message id. Dispatch's transaction 2 takes it before its re-match;
 * the webhook takes it around its lookup and unmatched record: whichever comes second sees what the first committed.
 */
async function lockProviderId(client: PoolClient, provider: string, providerMessageId: string): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1 || ':' || $2))`, [provider, providerMessageId]);
}

/** A runtime transaction without a tenant (ADR-0016): only the definer functions answer anything there. */
const tenantless = <T>(pool: Pool, fn: (client: PoolClient) => Promise<T>) =>
  withRequestTransaction(pool, { tenantId: null }, ({ client }) => fn(client));

const scopeOf = async (
  c: PoolClient,
  input: { provider: CallbackProvider; clientReference: string | null; providerMessageId: string | null },
): Promise<CallbackScope | null> => {
  if (!input.clientReference && !input.providerMessageId) return null;
  const { rows } = await c.query<{ tenant_id: string; property_id: string | null; message_id: string }>(
    `SELECT tenant_id, property_id, message_id FROM communications.callback_scope($1, $2, $3)`,
    [callbackChannelOf(input.provider), input.clientReference, input.providerMessageId],
  );
  const r = rows.length === 1 ? rows[0] : undefined;
  return r ? { tenantId: r.tenant_id, propertyId: r.property_id, messageId: r.message_id } : null;
};

export class PgCallbackScopeResolver implements CallbackScopeResolver {
  constructor(private readonly pool: Pool) {}

  /** The definer lookup alone (read-only, no lock): the tenant, property and message of a callback, or null. */
  resolve(input: {
    provider: CallbackProvider;
    clientReference: string | null;
    providerMessageId: string | null;
  }): Promise<CallbackScope | null> {
    return tenantless(this.pool, (c) => scopeOf(c, input));
  }

  /**
   * R28 M1: one tenantless transaction: the provider-id lock (when the callback carries a provider id), the definer lookup and,
   * when no message matches, the definer record of the unmatched callback.
   */
  resolveOrRecord(row: ProviderCallbackRow): Promise<{ scope: CallbackScope | null; recorded: boolean }> {
    return tenantless(this.pool, async (c) => {
      if (row.providerMessageId) await lockProviderId(c, row.provider, row.providerMessageId);
      const scope = await scopeOf(c, row);
      if (scope) return { scope, recorded: false };
      const { rows } = await c.query<{ stored: boolean }>(
        `SELECT communications.record_unmatched_callback($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) AS stored`,
        [
          row.id,
          row.provider,
          row.eventKey,
          row.clientReference,
          row.providerMessageId,
          row.status,
          row.errorCode,
          row.providerAt,
          row.bodyHash,
          row.receivedAt,
        ],
      );
      return { scope: null, recorded: rows[0]?.stored === true };
    });
  }
}

/** ADR-0018 / R29 nit: the platform side of unmatched callbacks; constructed on the ps_system pool (the definer functions). */
export class PgUnmatchedCallbackStore implements UnmatchedCallbackStore {
  constructor(private readonly pool: Pool) {}

  rematchCandidates(limit: number): Promise<RematchCandidate[]> {
    return tenantless(this.pool, async (c) => {
      const { rows } = await c.query<{
        callback_id: string;
        provider: string;
        provider_message_id: string;
        tenant_id: string;
        property_id: string | null;
        message_id: string;
      }>(
        `SELECT callback_id, provider, provider_message_id, tenant_id, property_id, message_id
           FROM communications.rematch_candidates($1)`,
        [limit],
      );
      return rows
        .filter((r): r is typeof r & { provider: CallbackProvider } => isCallbackProvider(r.provider))
        .map((r) => ({
          callbackId: r.callback_id,
          provider: r.provider,
          providerMessageId: r.provider_message_id,
          tenantId: r.tenant_id,
          propertyId: r.property_id,
          messageId: r.message_id,
        }));
    });
  }

  purge(cutoffs: {
    unmatchedAlertedBefore: Date;
    matchedBefore: Date;
  }): Promise<{ unmatched: number; matched: number }> {
    return tenantless(this.pool, async (c) => {
      const { rows } = await c.query<{ unmatched: string; matched: string }>(
        `SELECT unmatched, matched FROM communications.purge_provider_callbacks($1, $2)`,
        [cutoffs.unmatchedAlertedBefore, cutoffs.matchedBefore],
      );
      return { unmatched: Number(rows[0]?.unmatched ?? 0), matched: Number(rows[0]?.matched ?? 0) };
    });
  }

  alertOverdue(receivedBefore: Date, at: Date): Promise<Array<{ provider: CallbackProvider; count: number }>> {
    return tenantless(this.pool, async (c) => {
      const { rows } = await c.query<{ provider: string; count: string }>(
        `SELECT provider, count FROM communications.alert_unmatched_callbacks($1, $2)`,
        [receivedBefore, at],
      );
      return rows
        .filter((r): r is { provider: CallbackProvider; count: string } => isCallbackProvider(r.provider))
        .map((r) => ({ provider: r.provider, count: Number(r.count) }));
    });
  }
}

export class PgCommunicationsOpsSettings implements CommunicationsOpsSettings {
  constructor(private readonly pool: Pool) {}

  get(): Promise<OpsThresholds> {
    return tenantless(this.pool, async (c) => {
      const { rows } = await c.query<{ unmatched_grace_minutes: number; backfill_wait_alert_minutes: number }>(
        `SELECT unmatched_grace_minutes, backfill_wait_alert_minutes FROM communications.ops_thresholds()`,
      );
      return {
        unmatchedGraceMinutes: rows[0]?.unmatched_grace_minutes ?? DEFAULT_UNMATCHED_GRACE_MINUTES,
        backfillWaitAlertMinutes: rows[0]?.backfill_wait_alert_minutes ?? DEFAULT_BACKFILL_WAIT_ALERT_MINUTES,
      };
    });
  }
}
