import {
  RECEIPT_RENDERED,
  ReceiptDocumentService,
  ReceivablesNotifier,
  type ReceiptRenderOutcome,
} from '@propsquare/application-receivables';
import {
  FakeReceivablesObjectStore,
  PgReceiptTokenRenderReader,
  ReceiptTokenVault,
} from '@propsquare/infrastructure-receivables';
import type { FakeNotificationPort } from '@propsquare/platform';
import { communicationsPipeline, type Delivered } from './e2e-communications';
import { uowOf } from './e2e-worker';
import type { Harness } from './harness';
import { recordingRequests } from './notice-requests';
import { sql } from './receivables-s2';

/**
 * I5 slice 8 (E2E-03, E2E-04, RCT-01, RCT-05, RCT-08): the two receipt steps of the worker, driven from the outbox with the use
 * cases the worker composes, as e2e-worker.ts does for the invoice steps. The renderer is the receipt document use case with a
 * stand-in PDF writer that keeps what the PDF would print (its verification link, whose fragment is the token, so the journey
 * can open the public page the way a reader of the receipt would). I7 slice 3 (OQ-342): the notifier writes a notice request to the
 * receivables outbox; the Communications pipeline (e2e-communications.ts) then decides and sends it through the fake providers,
 * and each request is also mirrored to the notification port fake that earlier journeys read (A15 bridge, request granularity).
 * Each outbox row is handled once; the use cases are idempotent on their own.
 */
type OutboxRow = {
  id: string;
  tenant_id: string;
  property_id: string;
  type: string;
  payload: Record<string, unknown>;
};

export interface ReceiptWorker {
  /** Renders every receipt named by an unhandled receipt.issued or receipt.cancelled event of the property. */
  renderAll(propertyId: string): Promise<ReceiptRenderOutcome[]>;
  /** Delivers every unhandled receipt.rendered event of the property through the notification port fake. */
  deliverAll(propertyId: string): Promise<string[]>;
  /** The verification link printed on the latest render of a receipt. */
  linkOf(receiptId: string): string | undefined;
  /** What Communications decided for a receipt: one row per channel (email, in-app), with the template (I7 slice 3). */
  deliveriesOf(tenantId: string, receiptId: string): Array<{ channel: string; templateKey: string }>;
  /** I5 slice 9 (RCT-07): renders every copy named by an unhandled receipt.reprint-requested event of the property. */
  renderCopies(propertyId: string): Promise<ReceiptRenderOutcome[]>;
  /** I5 slice 9 (RCT-07): delivers every unhandled receipt.reprint-rendered event of the property (a re-send reaches the payer). */
  deliverCopies(propertyId: string): Promise<string[]>;
  /** I5 slice 9 (RCT-07): the duplicate marks printed by the renders of a receipt, in render order (null for an original). */
  marksOf(receiptId: string): Array<string | null>;
}

export function receiptWorker(h: Harness, webOrigin: string): ReceiptWorker {
  const s = h.built.services;
  const links = new Map<string, string>();
  const marks = new Map<string, Array<string | null>>();
  const handled = new Set<string>();
  const port = s.notifications as FakeNotificationPort;
  const renderer = new ReceiptDocumentService({
    uow: uowOf(h),
    objects: new FakeReceivablesObjectStore(h.clock),
    renderer: {
      renderReceipt: async (document) => {
        const d = document as unknown as { receiptId?: string; verification?: { link?: string } | null };
        if (d.receiptId && d.verification?.link) links.set(d.receiptId, d.verification.link);
        if (d.receiptId)
          marks.set(d.receiptId, [
            ...(marks.get(d.receiptId) ?? []),
            (document as unknown as { duplicateMark?: string }).duplicateMark ?? null,
          ]);
        return new TextEncoder().encode('%PDF-1.4\n%synthetic receipt\n%%EOF\n');
      },
    },
    clock: h.clock,
    ids: h.ids,
    tokens: new PgReceiptTokenRenderReader(h.built.pool, new ReceiptTokenVault(Buffer.alloc(32, 11))),
    sources: {
      property: async (t, p) => {
        const brief = (await s.tenancyQueries.getProperties(t, [p]))[0];
        return brief
          ? { name: brief.name, timezone: brief.timezone, addressLines: [brief.address?.line1 ?? ''] }
          : null;
      },
      units: async (t, p, ids) =>
        (await s.registryQueries.getUnitFacts(t, p, [...ids])).map((u) => ({ id: u.id, code: u.code })),
      members: async (t, p, ids) =>
        (await s.residencyQueries.getMembers(t, p, [...ids])).map((m) => ({
          id: m.id,
          name: m.name,
          status: m.status,
        })),
      primaryOccupants: (t, p, ids, asOf) => s.residencyQueries.getPrimaryOccupants(t, p, [...ids], asOf),
      collectorNames: async () => new Map(),
    },
    webBaseUrl: webOrigin,
    log: () => undefined,
  });
  const pipeline = communicationsPipeline(h);
  let delivered: Delivered[] = [];
  const notifier = new ReceivablesNotifier({ uow: recordingRequests(uowOf(h), (r) => void port.send(r)) });
  /** Runs the Communications steps for the tenants of the handled rows and refreshes what they decided. */
  const communicate = async (tenantIds: readonly string[]) => {
    for (const t of new Set(tenantIds)) {
      await pipeline.run(t);
      delivered = [...delivered.filter((d) => d.tenantId !== t), ...(await pipeline.deliveries(t))];
    }
  };
  const rows = (propertyId: string, types: string[]) =>
    sql<OutboxRow>(
      h,
      `SELECT id, tenant_id, property_id, type, payload FROM receivables.outbox_event
        WHERE property_id = $1 AND type = ANY($2::text[]) ORDER BY occurred_at, id`,
      [propertyId, types],
    );
  return {
    async renderAll(propertyId) {
      const out: ReceiptRenderOutcome[] = [];
      for (const r of await rows(propertyId, ['receivables.receipt.issued.v1', 'receivables.receipt.cancelled.v1'])) {
        if (handled.has(r.id)) continue;
        handled.add(r.id);
        const input = {
          tenantId: r.tenant_id,
          propertyId: r.property_id,
          receiptId: String(r.payload.receiptId),
          eventId: r.id,
        };
        out.push(
          r.type.endsWith('issued.v1') ? await renderer.renderIssued(input) : await renderer.renderCancelled(input),
        );
      }
      return out;
    },
    async deliverAll(propertyId) {
      const out: string[] = [];
      const tenants: string[] = [];
      for (const r of await rows(propertyId, [RECEIPT_RENDERED])) {
        if (handled.has(r.id)) continue;
        handled.add(r.id);
        tenants.push(r.tenant_id);
        out.push(
          await notifier.handleReceiptRendered({
            eventId: r.id,
            tenantId: r.tenant_id,
            propertyId: r.property_id,
            payload: r.payload as {
              receiptId: string;
              paymentId: string;
              accountId: string;
              state: 'issued';
              receiptVersion: number;
            },
          }),
        );
      }
      await communicate(tenants);
      return out;
    },
    async renderCopies(propertyId) {
      const out: ReceiptRenderOutcome[] = [];
      for (const r of await rows(propertyId, ['receivables.receipt.reprint-requested.v1'])) {
        if (handled.has(r.id)) continue;
        handled.add(r.id);
        out.push(
          await renderer.renderReprint({
            tenantId: r.tenant_id,
            propertyId: r.property_id,
            reprintId: String(r.payload.reprintId),
            eventId: r.id,
          }),
        );
      }
      return out;
    },
    async deliverCopies(propertyId) {
      const out: string[] = [];
      const tenants: string[] = [];
      for (const r of await rows(propertyId, ['receivables.receipt.reprint-rendered.v1'])) {
        if (handled.has(r.id)) continue;
        handled.add(r.id);
        tenants.push(r.tenant_id);
        out.push(
          await notifier.handleReprintRendered({
            eventId: r.id,
            tenantId: r.tenant_id,
            propertyId: r.property_id,
            payload: r.payload as { reprintId: string; receiptId: string; kind: 'print' | 'resend' },
          }),
        );
      }
      await communicate(tenants);
      return out;
    },
    marksOf: (receiptId) => [...(marks.get(receiptId) ?? [])],
    linkOf: (receiptId) => links.get(receiptId),
    deliveriesOf: (tenantId, receiptId) =>
      delivered
        .filter((d) => d.tenantId === tenantId && d.data.receiptId === receiptId)
        .map((d) => ({ channel: d.channel, templateKey: d.templateKey })),
  };
}
