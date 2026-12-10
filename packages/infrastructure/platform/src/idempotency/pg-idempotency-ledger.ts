import {
  abort,
  appError,
  AppErrorCodes,
  type IdempotencyClaim,
  type IdempotencyDecision,
  type IdempotencyLedger,
} from '@propsquare/application-kernel';
import { quoteSchema } from '../db/identifiers';
import type { PoolClient } from '../db/pool';
import { bigintReplacer } from '../outbox/outbox';

export interface PgIdempotencyLedgerOptions {
  /** The context schema whose `idempotency_key` table holds the claims (migrations 0004 to 0021). */
  readonly schema: string;
  /** Claims older than this are expired: the key may be used again (ADR-0007 retention). */
  readonly retentionMs: number;
  /**
   * I7 slice 1 fix (OQ-352): for a ledger whose claim commits before the effect (a provider call with no transaction open), a
   * claim with no answer older than this lease is taken over as new (the request that made it crashed). Unset: an unanswered
   * claim stays in progress until the retention, as before.
   */
  readonly pendingLeaseMs?: number;
}

interface ClaimRow {
  request_hash: string;
  status_code: number | null;
  response: unknown;
  created_at: Date;
}

/**
 * PostgreSQL ledger of one unit of work (ADR-0007). It runs on the transaction's own connection, so the claim
 * commits or rolls back with the effect.
 *
 * Storage (the existing `<schema>.idempotency_key` shape, no migration):
 * - `tenant_id` + `key`: `key` holds `<actorId>:<client key>`, so keys are scoped per tenant (RLS and the column)
 *   and per actor (the key prefix). A colon cannot appear in a client key (contracts IDEMPOTENCY_KEY_RE).
 * - `status_code` NULL means "claimed, no response yet". A claim only becomes visible to other transactions when the
 *   first one commits, so NULL is only seen by a racing writer in the same instant: it answers 409 defensively.
 */
export class PgIdempotencyLedger implements IdempotencyLedger {
  private readonly table: string;

  constructor(
    private readonly client: PoolClient,
    private readonly opts: PgIdempotencyLedgerOptions,
  ) {
    this.table = `${quoteSchema(opts.schema)}.idempotency_key`;
  }

  async claim(claim: IdempotencyClaim): Promise<IdempotencyDecision> {
    const storedKey = `${claim.actorId}:${claim.key}`;
    const inserted = await this.client.query(
      `INSERT INTO ${this.table} (tenant_id, key, request_hash, status_code, response, created_at)
       VALUES ($1, $2, $3, NULL, NULL, $4)
       ON CONFLICT (tenant_id, key) DO NOTHING`,
      [claim.tenantId, storedKey, claim.requestHash, claim.now],
    );
    if (inserted.rowCount === 1) return { kind: 'proceed' };

    // m1: the row is locked while it is read and, on takeover, rewritten. Two racing reuses of an expired key therefore
    // serialise: the second waits for the first to commit and then sees its response (ADR-0007).
    const { rows } = await this.client.query<ClaimRow>(
      `SELECT request_hash, status_code, response, created_at FROM ${this.table} WHERE tenant_id = $1 AND key = $2 FOR UPDATE`,
      [claim.tenantId, storedKey],
    );
    const row = rows[0];
    if (!row) throw new Error('idempotency claim disappeared during the claim');

    const age = claim.now.getTime() - new Date(row.created_at).getTime();
    const leaseOver =
      row.status_code === null && this.opts.pendingLeaseMs !== undefined && age >= this.opts.pendingLeaseMs;
    if (age >= this.opts.retentionMs || leaseOver) {
      await this.client.query(
        `UPDATE ${this.table} SET request_hash = $3, status_code = NULL, response = NULL, created_at = $4
          WHERE tenant_id = $1 AND key = $2`,
        [claim.tenantId, storedKey, claim.requestHash, claim.now],
      );
      return { kind: 'proceed' };
    }
    if (row.request_hash !== claim.requestHash) {
      abort(
        appError(AppErrorCodes.IDEMPOTENCY_KEY_REUSED, 'This Idempotency-Key was already used for a different request'),
      );
    }
    if (row.status_code === null) {
      abort(
        appError(AppErrorCodes.IDEMPOTENCY_IN_PROGRESS, 'A request with this Idempotency-Key is still in progress'),
      );
    }
    return { kind: 'replay', status: row.status_code, body: row.response };
  }

  /**
   * OQ-352: frees a claim that has no answer yet (the effect was refused or failed after a committed claim), so the same key
   * may be used again at once. An answered claim is never released.
   */
  async release(claim: IdempotencyClaim): Promise<void> {
    await this.client.query(`DELETE FROM ${this.table} WHERE tenant_id = $1 AND key = $2 AND status_code IS NULL`, [
      claim.tenantId,
      `${claim.actorId}:${claim.key}`,
    ]);
  }

  async complete(
    claim: IdempotencyClaim,
    response: { readonly status: number; readonly body: unknown },
  ): Promise<void> {
    await this.client.query(
      `UPDATE ${this.table} SET status_code = $3, response = $4::jsonb WHERE tenant_id = $1 AND key = $2`,
      [
        claim.tenantId,
        `${claim.actorId}:${claim.key}`,
        response.status,
        JSON.stringify(response.body ?? null, bigintReplacer),
      ],
    );
  }
}
