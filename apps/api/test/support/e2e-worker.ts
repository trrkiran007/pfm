import {
  INVOICE_POSTED,
  INVOICE_RUN_POST_REQUESTED,
  InvoiceRunPoster,
  ReceivablesNotifier,
} from '@propsquare/application-receivables';
import { PgReceivablesUnitOfWork } from '@propsquare/infrastructure-receivables';
import { UuidV7Generator } from '@propsquare/platform';
import type { Harness } from './harness';
import { recordingRequests } from './notice-requests';
import { sql } from './receivables-s2';

/**
 * I4 slice 8 (E2E-02): the two worker steps the journey needs, driven from the outbox with the application use cases the
 * worker composes (apps/worker/src/composition): the run poster for `receivables.invoice-run.post-requested.v1` and the
 * receivables notifier for `receivables.invoice.posted.v1`. Each outbox row is delivered once; the use cases are
 * idempotent on their own, so a repeated call here would change nothing.
 */

const ids = new UuidV7Generator();
const kek = Buffer.alloc(32, 7);

export function uowOf(h: Harness): PgReceivablesUnitOfWork {
  return new PgReceivablesUnitOfWork({ pool: h.built.pool, kek, ids, clock: h.clock });
}

/** The run poster the worker composes, over the API harness's database and published queries (NFR-02 harness reuses it). */
export function posterOf(h: Harness, uow: PgReceivablesUnitOfWork = uowOf(h)): InvoiceRunPoster {
  const s = h.built.services;
  return new InvoiceRunPoster({
    uow,
    ids,
    clock: h.clock,
    properties: {
      find: async (t, p) => {
        const brief = (await s.tenancyQueries.getProperties(t, [p]))[0];
        return brief ? { timezone: brief.timezone, archived: brief.status === 'archived', name: brief.name } : null;
      },
    },
    parties: {
      members: async (t, p, memberIds) =>
        (await s.residencyQueries.getMembers(t, p, [...memberIds])).map((m) => ({
          id: m.id,
          name: m.name,
          status: m.status,
        })),
    },
  });
}

type OutboxRow = {
  id: string;
  tenant_id: string;
  property_id: string;
  aggregate_id: string;
  payload: Record<string, unknown>;
};

const postDelivered = new Set<string>();
/** Delivers every undelivered post request of the property to the poster; a run is posted when its request returns. */
export async function drainRunPosts(h: Harness, propertyId: string): Promise<void> {
  const rows = await sql<OutboxRow>(
    h,
    `SELECT id, tenant_id, property_id, aggregate_id, payload FROM receivables.outbox_event
      WHERE type = $1 AND property_id = $2 ORDER BY occurred_at, id`,
    [INVOICE_RUN_POST_REQUESTED, propertyId],
  );
  const poster = posterOf(h);
  for (const r of rows) {
    if (postDelivered.has(r.id)) continue;
    postDelivered.add(r.id);
    await poster.postRequested({
      tenantId: r.tenant_id,
      propertyId: r.property_id,
      runId: r.aggregate_id,
      eventId: r.id,
      requestedBy: String(r.payload.requestedBy),
      requestId: r.id,
    });
  }
}

const noticeDelivered = new Set<string>();
/** Delivers every undelivered invoice-posted event of the property to the receivables notifier (one notice per bill-to member). */
export async function drainInvoiceNotices(h: Harness, propertyId: string): Promise<void> {
  const rows = await sql<OutboxRow>(
    h,
    `SELECT id, tenant_id, property_id, aggregate_id, payload FROM receivables.outbox_event
      WHERE type = $1 AND property_id = $2 ORDER BY occurred_at, id`,
    [INVOICE_POSTED, propertyId],
  );
  // I7 slice 3 (OQ-342): the notifier writes a notice request to the receivables outbox; each request is mirrored to the
  // notification port fake the journeys read (A15 bridge: one delivery per request; channels are Communications' decision).
  const port = h.built.services.notifications;
  const notifier = new ReceivablesNotifier({ uow: recordingRequests(uowOf(h), (r) => void port.send(r)) });
  for (const r of rows) {
    if (noticeDelivered.has(r.id)) continue;
    noticeDelivered.add(r.id);
    await notifier.handleInvoicePosted({
      eventId: r.id,
      tenantId: r.tenant_id,
      propertyId: r.property_id,
      payload: { invoiceId: String(r.payload.invoiceId) },
    });
  }
}
