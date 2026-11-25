import type { ReceivablesScope, ReceivablesTx, ReceivablesUnitOfWork } from './ports';

/**
 * I4 slice 7 fix 2 (F5 rework, CLAUDE.md 9, the Slice 6 M4 lesson): a document render never runs inside a database
 * transaction. A delivery (1) takes a short claim in its own transaction, (2) renders and stores the object with no
 * transaction open, (3) records the result in a second short transaction and releases the claim. A failed render releases
 * the claim so the redelivery renders; a claim whose lease has lapsed can be taken again. A delivery that finds a live lease
 * held by another reports 'in_progress'; the worker waits between attempts (bounded) and then retries the delivery.
 */

/** The lease of a claim: a render that runs longer than this may be taken over (the object is then written again, same key). */
export const RENDER_LEASE_MS = 120_000;
/** The worker waits this long between attempts on a subject another delivery is rendering, for at most RENDER_WAIT_POLLS. */
export const RENDER_WAIT_POLL_MS = 50;
export const RENDER_WAIT_POLLS = 600;

/** Thrown by the worker when another delivery still holds a live lease after the bounded wait: the queue retries later. */
export class RenderInProgressError extends Error {
  constructor(subjectId: string) {
    super(`a render of ${subjectId} is still in progress elsewhere; the delivery is retried`);
    this.name = 'RenderInProgressError';
  }
}

export interface RenderClaimRequest {
  /** The lease holder: one name per document kind, shared by every consumer that renders it. */
  readonly claimant: string;
  /** The inbox name of the consuming handler (ADR-0006). */
  readonly inboxConsumer: string;
  readonly subjectId: string;
  readonly eventId: string;
  readonly ownerId: string;
  readonly now: () => Date;
}

export type RenderClaimStep =
  { readonly done: 'duplicate' | 'not_found' } | { readonly claimed: true } | { readonly busy: true };

/**
 * One attempt to take the render claim of a subject, in one short transaction. `done` when the event is already in the inbox
 * or the subject needs no render (`before` answers 'not_found' or 'duplicate'); `busy` when a live lease is held by another
 * owner; otherwise `claimed`.
 */
export async function takeRenderClaim(
  uow: ReceivablesUnitOfWork,
  scope: ReceivablesScope,
  req: RenderClaimRequest,
  before: (tx: ReceivablesTx) => Promise<'not_found' | 'duplicate' | null>,
): Promise<RenderClaimStep> {
  return uow.run(scope, async (tx): Promise<RenderClaimStep> => {
    await tx.inbox.lock(`${req.claimant}:${req.subjectId}`);
    if (await tx.inbox.seen(req.inboxConsumer, req.eventId)) return { done: 'duplicate' };
    const early = await before(tx);
    if (early !== null) return { done: early };
    const now = req.now();
    const taken = await tx.renderClaims.take({
      consumer: req.claimant,
      subjectId: req.subjectId,
      ownerId: req.ownerId,
      leaseUntil: new Date(now.getTime() + RENDER_LEASE_MS),
      now,
    });
    return taken ? { claimed: true } : { busy: true };
  });
}

/** Gives back a claim this owner holds (after a failed render, or when the subject needs no render). */
export async function releaseRenderClaim(
  uow: ReceivablesUnitOfWork,
  scope: ReceivablesScope,
  consumer: string,
  subjectId: string,
  ownerId: string,
): Promise<void> {
  await uow.run(scope, (tx) => tx.renderClaims.release({ consumer, subjectId, ownerId }));
}
