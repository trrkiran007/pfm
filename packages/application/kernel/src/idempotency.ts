/**
 * Idempotent writes (ADR-0007 "Idempotency", CLAUDE.md section 8). Presentation derives the key and the request hash;
 * the use case runs `idempotentWrite` inside its own unit of work, so the claim and the stored response commit or roll
 * back together with the effect. A key therefore never records a response for an effect that did not happen.
 *
 * How to use it (slice 3 marks `POST /bookings` this way):
 *   1. Mark the route `idempotent: true` in the contract route table and `@Idempotent()` on the controller method.
 *   2. The controller takes `@IdempotencyKey() idem: BoundIdempotency` (apps/api/src/http/idempotency.ts) and passes
 *      `{ key, requestHash }` into the use case input, with the tenant and actor from the active context.
 *   3. The use case runs the write in one unit of work and wraps the effect:
 *        const ledger = new PgIdempotencyLedger(tx.client, { schema: 'bookings', retentionMs });  // platform
 *        return idempotentWrite(ledger, { key, requestHash, tenantId, actorId, now }, async () => ({ status: 201, body }));
 *      A replay returns `{ replayed: true, status, body }` with the first response and runs no effect.
 *   4. Wrap the unit of work in `abortable(...)` so IDEMPOTENCY_KEY_REUSED (422) and IDEMPOTENCY_IN_PROGRESS (409)
 *      come back as Results.
 */

/** Identity of one idempotent write. Keys never cross tenants or actors (scoped by both). */
export interface IdempotencyClaim {
  /** Client-supplied key, already format-checked by presentation (UUID or 16 to 128 safe characters). */
  readonly key: string;
  readonly tenantId: string;
  readonly actorId: string;
  /** Hash of method, route and canonical body, computed by presentation. Same key + other hash is a reuse. */
  readonly requestHash: string;
  readonly now: Date;
}

export type IdempotencyDecision =
  /** No completed response for this key: run the effect. */
  | { readonly kind: 'proceed' }
  /** A completed response with the same request hash exists: return it without running the effect. */
  | { readonly kind: 'replay'; readonly status: number; readonly body: unknown };

/**
 * Port: the key ledger of one context, bound to the transaction of the unit of work (the adapter writes the
 * context's `idempotency_key` table on the same connection as the effect).
 *
 * Contract:
 * - `claim` throws (aborts the unit of work) with IDEMPOTENCY_KEY_REUSED when the key exists with another hash.
 * - Concurrent requests with one key: the second blocks on the first transaction and then replays its response,
 *   because a claim is only visible once the first transaction has committed. No "in progress" state is stored.
 * - An expired claim (older than the configured retention) is taken over as new.
 */
export interface IdempotencyLedger {
  claim(claim: IdempotencyClaim): Promise<IdempotencyDecision>;
  /** Stores the first response. Called only after the effect succeeded, in the same transaction. */
  complete(claim: IdempotencyClaim, response: { readonly status: number; readonly body: unknown }): Promise<void>;
}

export interface IdempotentResponse<T> {
  readonly status: number;
  readonly body: T;
  readonly replayed: boolean;
}

/**
 * Runs an idempotent write inside the caller's unit of work. `ledger` must be the ledger of that transaction.
 * If `execute` throws, nothing is completed and the transaction rolls back with it.
 */
export async function idempotentWrite<T>(
  ledger: IdempotencyLedger,
  claim: IdempotencyClaim,
  execute: () => Promise<{ readonly status: number; readonly body: T }>,
): Promise<IdempotentResponse<T>> {
  const decision = await ledger.claim(claim);
  if (decision.kind === 'replay') return { status: decision.status, body: decision.body as T, replayed: true };
  const result = await execute();
  await ledger.complete(claim, { status: result.status, body: result.body });
  return { status: result.status, body: result.body, replayed: false };
}
