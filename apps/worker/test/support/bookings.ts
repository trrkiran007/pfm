import type { EventEnvelope } from '@propsquare/contracts';
import { UuidV7Generator } from '@propsquare/platform';
import type { WorkerDb } from './db';

/** Synthetic bookings fixtures (CLAUDE.md section 13): ids and instants only, no personal data. */
export const ids = new UuidV7Generator();
const HOUR = 3_600_000;

export interface Scope {
  readonly tenant: string;
  readonly property: string;
  readonly amenity: string;
}

/** A tenant row the scheduler can enumerate (ps_system sees id and status only, migration 0024). */
export async function seedTenant(db: WorkerDb, status: 'active' | 'suspended' = 'active'): Promise<string> {
  const id = ids.next();
  await db.superPool.query(
    `INSERT INTO tenancy.tenant (id, legal_name, plan_id, status, country, default_currency, default_timezone,
       billing_contact, settings)
     SELECT $1, 'Synthetic Tenant', p.id, $2, 'IN', 'INR', 'Asia/Kolkata', '{}'::jsonb, '{}'::jsonb
     FROM tenancy.plan p ORDER BY p.id LIMIT 1`,
    [id, status],
  );
  return id;
}

/** A property with one exclusive amenity; each booking gets its own so bookings never overlap (BR-BKG-01). */
export async function seedScope(db: WorkerDb, tenant: string): Promise<Scope> {
  const s: Scope = { tenant, property: ids.next(), amenity: ids.next() };
  await db.superPool.query(
    `INSERT INTO bookings.amenity (id, tenant_id, property_id, name, category, capacity, status, mode, approval_mode,
                                   slot_minutes, buffer_minutes, eligibility, limits, version)
     VALUES ($1,$2,$3,$4,'Court',1,'active','exclusive','auto_confirm',60,0,'{}'::jsonb,'{}'::jsonb,1)`,
    [s.amenity, tenant, s.property, `Court ${s.amenity}`],
  );
  return s;
}

export interface SeededBooking {
  readonly id: string;
  readonly memberId: string;
  readonly scope: Scope;
  readonly startsAt: Date;
}

/** A booking with its own amenity; `startsAt` is the slot start the reminders are measured from. */
export async function seedBooking(
  db: WorkerDb,
  tenant: string,
  o: { readonly status: string; readonly startsAt: Date; readonly holdExpiresAt?: Date | null },
): Promise<SeededBooking> {
  const scope = await seedScope(db, tenant);
  const id = ids.next();
  const memberId = ids.next();
  const endsAt = new Date(o.startsAt.getTime() + HOUR);
  const terms = JSON.stringify({
    termsHash: 'b'.repeat(64),
    canonicalTerms: 'synthetic terms',
    amenity: { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'auto_confirm' },
    cancellationTiers: [{ hoursBefore: 0, refundPercent: 0 }],
  });
  await db.superPool.query(
    `INSERT INTO bookings.booking (id, tenant_id, property_id, amenity_id, member_id, starts_at, ends_at, blocked_during,
                                   head_count, exclusive, status, hold_expires_at, created_by_kind, terms_snapshot, version)
     VALUES ($1,$2,$3,$4,$5,$6,$7, tstzrange($6, $7, '[)'), 1, true, $8, $9, 'consumer', $10::jsonb, 1)`,
    [id, tenant, scope.property, scope.amenity, memberId, o.startsAt, endsAt, o.status, o.holdExpiresAt ?? null, terms],
  );
  return { id, memberId, scope, startsAt: o.startsAt };
}

export async function seedReminder(db: WorkerDb, b: SeededBooking, offsetHours: number): Promise<string> {
  const id = ids.next();
  const due = new Date(b.startsAt.getTime() - offsetHours * HOUR);
  await db.superPool.query(
    `INSERT INTO bookings.booking_reminder (id, tenant_id, property_id, booking_id, offset_hours, due_at)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [id, b.scope.tenant, b.scope.property, b.id, offsetHours, due],
  );
  return id;
}

/** Outbox rows of one tenant and type, as the relay delivers them (ADR-0006 envelope). */
export async function outboxEnvelopes(db: WorkerDb, tenant: string, type: string): Promise<EventEnvelope[]> {
  const { rows } = await db.superPool.query<{
    id: string;
    type: string;
    occurred_at: Date;
    tenant_id: string;
    property_id: string | null;
    aggregate_id: string;
    payload: Record<string, unknown>;
  }>(
    `SELECT id, type, occurred_at, tenant_id, property_id, aggregate_id, payload
       FROM bookings.outbox_event WHERE tenant_id = $1 AND type = $2 ORDER BY id`,
    [tenant, type],
  );
  return rows.map((r) => ({
    id: r.id,
    type: r.type,
    occurredAt: new Date(r.occurred_at).toISOString(),
    tenantId: r.tenant_id,
    propertyId: r.property_id,
    aggregateId: r.aggregate_id,
    payload: r.payload,
    traceparent: null,
  }));
}

export async function outboxCount(db: WorkerDb, tenant: string, type: string): Promise<number> {
  const { rows } = await db.superPool.query<{ n: string }>(
    'SELECT count(*)::text AS n FROM bookings.outbox_event WHERE tenant_id = $1 AND type = $2',
    [tenant, type],
  );
  return Number(rows[0]!.n);
}

/**
 * Writes one outbox row as the bookings context does in the transaction of the change (ADR-0006), and returns the
 * envelope the relay would deliver for it.
 */
export async function writeOutbox(
  db: WorkerDb,
  tenant: string,
  propertyId: string,
  type: string,
  aggregateId: string,
  payload: Record<string, unknown>,
): Promise<EventEnvelope> {
  const id = ids.next();
  await db.superPool.query(
    `INSERT INTO bookings.outbox_event (id, tenant_id, property_id, type, aggregate_id, payload, occurred_at)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb, now())`,
    [id, tenant, propertyId, type, aggregateId, JSON.stringify(payload)],
  );
  const [envelope] = (await outboxEnvelopes(db, tenant, type)).filter((e) => e.id === id);
  if (!envelope) throw new Error('outbox row not written');
  return envelope;
}

/** The payload of a core booking event (created, confirmed, pending-approval), as the context writes it. */
export function corePayload(b: SeededBooking, status: string, startsAt: Date) {
  return {
    bookingId: b.id,
    amenityId: b.scope.amenity,
    memberId: b.memberId,
    unitId: null,
    startsAt: startsAt.toISOString(),
    endsAt: new Date(startsAt.getTime() + 3_600_000).toISOString(),
    headCount: 1,
    status,
    createdByKind: 'consumer',
  };
}

/**
 * I7 slice 3 (ADR-0018 M4, OQ-342): the notice requests the bookings context wrote into its outbox for a tenant, oldest first
 * (the payload of each `bookings.notification.requested.v1`).
 */
export async function noticeRequests(db: WorkerDb, tenant: string): Promise<Record<string, unknown>[]> {
  return (await outboxEnvelopes(db, tenant, 'bookings.notification.requested.v1')).map((e) => e.payload);
}
