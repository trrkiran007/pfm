import { AnnouncementFanOut } from '@propsquare/application-communications';
import { createAnnouncementAudienceQueries } from '@propsquare/application-receivables';
import { createResidencyAudienceQueries } from '@propsquare/application-residency';
import { PgCommunicationsAnnouncementUnitOfWork } from '@propsquare/infrastructure-communications';
import { PgReceivablesUnitOfWork } from '@propsquare/infrastructure-receivables';
import { PgResidencyUnitOfWork } from '@propsquare/infrastructure-residency';
import { UuidV7Generator } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { buildWorld, type World } from './support/world';

/**
 * COM-04 performance proposal (I7.md "Tests": k6 proposal, not a BRD target; OQ-316): a 7,500-recipient announcement is fully
 * queued in under 5 minutes. Run by `pnpm test:perf`, never by the gates. Timing covers the send request through the API and the
 * fan-out the worker runs on its trigger (recipients resolved, written in chunks, each notified once per channel: a notification,
 * an in-app item and a queued email with its `message.queued.v1`) until the announcement is `sent`. The members are set-up and
 * not timed. Excluded: the dispatch to the providers (the 15-minute half of the proposal: dispatch is the slice 3 path), the
 * relay and the network (the API and the fan-out run in-process on localhost). The fan-out is the worker's use case composed over
 * the harness database as apps/worker composes it. Synthetic data only.
 */
const RECIPIENTS = 7500;
const LIMIT_MS = 5 * 60 * 1000;
const ids = new UuidV7Generator();
const kek = Buffer.alloc(32, 7);

let h: Harness;
let w: World;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  const members = Array.from({ length: RECIPIENTS }, () => ids.next());
  await h.db.superPool.query(
    `INSERT INTO residency.member (id, tenant_id, property_id, name, email, status)
     SELECT m, $2, $3, 'Perf Resident', 'perf.' || m || '@example.test', 'active' FROM unnest($1::uuid[]) AS m`,
    [members, w.alpha.tenantId, w.alpha.p1],
  );
}, 900_000);
afterAll(async () => {
  await h?.close();
});

function fanOut(): AnnouncementFanOut {
  const s = h.built.services;
  const deps = { pool: h.built.pool, kek, ids, clock: h.clock };
  return new AnnouncementFanOut({
    uow: new PgCommunicationsAnnouncementUnitOfWork(deps),
    ids,
    clock: h.clock,
    properties: { facts: (t, p) => s.tenancyQueries.getPropertyMessagingFacts(t, p) },
    plans: {
      enabledChannels: (t) => s.tenancyQueries.getEnabledChannels(t),
      monthlyNotificationLimit: async () => null,
    },
    directory: { getMembers: (t, p, list) => s.residencyQueries.getMembers(t, p, list) },
    // The preference backfill of the tenant is done (its members were created with no stored preferences: the defaults apply).
    backfill: { isDone: async () => true, schedule: async () => undefined },
    monitor: { count: () => undefined, alert: () => undefined },
    audience: {
      units: { getUnitFacts: (t, p) => s.registryQueries.getUnitFacts(t, p, null) },
      members: createResidencyAudienceQueries(new PgResidencyUnitOfWork(deps), {
        timezones: async (t, list) =>
          new Map((await s.tenancyQueries.getProperties(t, list)).map((b) => [b.id, b.timezone] as const)),
      }),
      defaulters: createAnnouncementAudienceQueries(new PgReceivablesUnitOfWork(deps)),
      // R48: a unit account's bill-to member through Residency.
      occupants: {
        getPrimaryOccupants: (t, p, unitIds, asOf) => s.residencyQueries.getPrimaryOccupants(t, p, [...unitIds], asOf),
      },
    },
  });
}

describe('COM-04 performance proposal: a 7,500-recipient announcement is queued in under 5 minutes', () => {
  it('COM-04 / OQ-316: send now through the API, then the fan-out: every recipient once per channel, sent, under 5 minutes', async () => {
    const draft = await h.post(`/properties/${w.alpha.p1}/announcements`, w.alpha.admin.accessToken, {
      title: 'Water supply interruption',
      body: 'Water supply will be interrupted on Sunday from 10:00 to 14:00.',
      audience: { kind: 'property' },
      channels: ['in_app', 'email'],
    });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const id = draft.body.id as string;
    const started = Date.now();
    const sent = await h.req('post', `/properties/${w.alpha.p1}/announcements/${id}/send`, {
      token: w.alpha.admin.accessToken,
      body: { version: 1 },
      headers: { 'Idempotency-Key': `perf-${ids.next()}` },
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    const trigger = await h.db.superPool.query<{ id: string }>(
      `SELECT id FROM communications.outbox_event WHERE type = 'communications.announcement.send-requested.v1' AND aggregate_id = $1`,
      [id],
    );
    expect(trigger.rows).toHaveLength(1);
    const outcome = await fanOut().run({
      tenantId: w.alpha.tenantId,
      propertyId: w.alpha.p1,
      announcementId: id,
      eventId: trigger.rows[0]!.id,
    });
    const elapsed = Date.now() - started;
    expect(outcome.kind).toBe('sent');
    const { rows } = await h.db.superPool.query<{
      recipients: number;
      email: number;
      distinct_email: number;
      in_app: number;
    }>(
      `SELECT (SELECT recipient_count FROM communications.announcement WHERE id = $1) AS recipients,
              (SELECT count(*)::int FROM communications.message
                WHERE template_key = 'communications.announcement' AND channel = 'email' AND status = 'queued'
                  AND source_event_id LIKE '%' || $1 || '%') AS email,
              (SELECT count(DISTINCT recipient_id)::int FROM communications.message
                WHERE template_key = 'communications.announcement' AND channel = 'email'
                  AND source_event_id LIKE '%' || $1 || '%') AS distinct_email,
              (SELECT count(*)::int FROM communications.in_app_item
                WHERE template_key = 'communications.announcement' AND source_event_id LIKE '%' || $1 || '%') AS in_app`,
      [id],
    );
    const r = rows[0]!;
    expect(r.recipients).toBeGreaterThanOrEqual(RECIPIENTS);
    expect([r.email, r.distinct_email, r.in_app]).toEqual([r.recipients, r.recipients, r.recipients]);
    console.info(`COM-04 perf: ${r.recipients} recipients x 2 channels queued in ${(elapsed / 1000).toFixed(1)} s`);
    expect(elapsed).toBeLessThan(LIMIT_MS);
  });
});
