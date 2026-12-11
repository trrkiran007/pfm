import {
  abort,
  appError,
  AppErrorCodes,
  OutboxNotificationRequestWriter,
  type EventOutbox,
  type OutboxEvent,
} from '@propsquare/application-kernel';
import { BookingErrorCodes } from '@propsquare/domain-bookings';
import type {
  BookingJobTx,
  BookingJobsUnitOfWork,
  BookingsScope,
  BookingsTx,
  BookingsUnitOfWork,
  StoredIdempotency,
} from '@propsquare/application-bookings';
import { PgAuditRecorder } from '@propsquare/infrastructure-audit';
import {
  appendProducerCheckedOutboxEvent,
  PgIdempotencyLedger,
  withRequestTransaction,
  withTenantTransaction,
  type Pool,
  type PoolClient,
  type Tx,
} from '@propsquare/platform';
import { domainError, type Clock, type IdGenerator } from '@propsquare/shared-kernel';
import {
  DrizzleAmenityRepository,
  DrizzleBlackoutRepository,
  DrizzleBookingDepositRepository,
  DrizzleBookingPaymentRepository,
  DrizzleDepositSweepJobRepository,
  DrizzleBookingRepository,
  DrizzleHoldJobRepository,
  DrizzleInboxRepository,
  DrizzlePendingStartJobRepository,
  DrizzlePolicyRepository,
  DrizzlePriceRepository,
  DrizzleReminderJobRepository,
  DrizzleScheduleRepository,
  DrizzleSettingsRepository,
  DrizzleTenantBookingPaymentReader,
} from './repositories';

export const BOOKINGS_SCHEMA = 'bookings';
/** ADR-0007 retention of idempotency claims for bookings (a day): a repeated key after that is a new request. */
export const BOOKINGS_IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1000;

export interface BookingsInfraDeps {
  readonly pool: Pool;
  readonly kek: Buffer;
  readonly ids: IdGenerator;
  readonly clock: Clock;
}

/** Outbox adapter for one transaction (ADR-0006): the event row commits with the change. */
export class SchemaOutbox implements EventOutbox {
  constructor(
    private readonly client: PoolClient,
    private readonly schema: string,
    private readonly deps: { ids: IdGenerator; clock: Clock },
  ) {}

  async append(event: OutboxEvent): Promise<void> {
    // I6 slice 4 (OQ-226): the widened I3 booking types are checked against their strict producer contract here.
    await appendProducerCheckedOutboxEvent(this.client, this.schema, event, this.deps);
  }
}

const UNIQUE_MESSAGES: Readonly<Record<string, string>> = {
  amenity_name_per_property: 'An amenity with this name already exists in this property',
};

/** Exclusion violation (BR-BKG-01): the database decided a race that the locks did not stop. A 409, never a 500. */
const EXCLUSION_VIOLATION = '23P01';

function sqlError(e: unknown): { code?: string; constraint?: string; message: string } {
  const top = e as { code?: string; constraint?: string; message?: string; cause?: unknown };
  const cause = (top.cause ?? {}) as { code?: string; constraint?: string; message?: string };
  return {
    code: top.code ?? cause.code,
    constraint: top.constraint ?? cause.constraint,
    message: `${top.message ?? ''}`,
  };
}

/** Database answers that a use case reports as domain answers instead of 500s (ADR-0007). Anything else rethrows. */
function mapSqlError(e: unknown): never {
  const { code, constraint } = sqlError(e);
  if (code === EXCLUSION_VIOLATION)
    abort(
      domainError(BookingErrorCodes.BOOKING_SLOT_TAKEN, 'The slot was just booked by someone else', [
        { constraint: constraint ?? null },
      ]),
    );
  if (code === '23505')
    abort(
      appError(AppErrorCodes.CONFLICT, UNIQUE_MESSAGES[constraint ?? ''] ?? 'A record with this value already exists', [
        { constraint: constraint ?? null },
      ]),
    );
  if (code === '40001' || code === '40P01')
    abort(appError(AppErrorCodes.CONFLICT, 'A concurrent change collided with this one; reload and retry'));
  throw e;
}

/** Every bookings unit of work is one PostgreSQL transaction with the RLS context of its scope (ADR-0004). */
export class PgBookingsUnitOfWork implements BookingsUnitOfWork {
  constructor(private readonly d: BookingsInfraDeps) {}

  /** Same key layout as PgIdempotencyLedger: `<actor>:<key>` under the tenant; an expired claim is not a record. */
  storedIdempotency(
    scope: { tenantId: string; propertyId: string },
    actorId: string,
    key: string,
  ): Promise<StoredIdempotency | null> {
    return withRequestTransaction(
      this.d.pool,
      { tenantId: scope.tenantId, propertyId: scope.propertyId, userId: actorId },
      async ({ client }) => {
        const { rows } = await client.query<{
          request_hash: string;
          status_code: number | null;
          response: unknown;
          created_at: Date;
        }>(
          `SELECT request_hash, status_code, response, created_at FROM bookings.idempotency_key WHERE tenant_id = $1 AND key = $2`,
          [scope.tenantId, `${actorId}:${key}`],
        );
        const row = rows[0];
        if (!row) return null;
        if (this.d.clock.now().getTime() - new Date(row.created_at).getTime() >= BOOKINGS_IDEMPOTENCY_RETENTION_MS)
          return null;
        return { requestHash: row.request_hash, statusCode: row.status_code, response: row.response };
      },
    );
  }

  run<T>(scope: BookingsScope, fn: (tx: BookingsTx) => Promise<T>): Promise<T> {
    const { tenantId, propertyId } = scope;
    const actor = scope.userId ?? null;
    return withRequestTransaction(this.d.pool, { tenantId, propertyId, userId: actor }, async ({ client, db }) => {
      try {
        return await fn({
          idempotency: new PgIdempotencyLedger(client, {
            schema: BOOKINGS_SCHEMA,
            retentionMs: BOOKINGS_IDEMPOTENCY_RETENTION_MS,
          }),
          amenities: new DrizzleAmenityRepository(db, tenantId, propertyId, actor),
          schedules: new DrizzleScheduleRepository(db, tenantId, propertyId, actor, this.d.ids),
          blackouts: new DrizzleBlackoutRepository(db, tenantId, propertyId, actor),
          prices: new DrizzlePriceRepository(db, tenantId, propertyId, actor, this.d.ids),
          policies: new DrizzlePolicyRepository(db, tenantId, propertyId, actor, this.d.ids),
          bookings: new DrizzleBookingRepository(db, tenantId, propertyId, actor, this.d.ids),
          settings: new DrizzleSettingsRepository(db, tenantId, propertyId, actor, this.d.ids),
          inbox: new DrizzleInboxRepository(db, tenantId),
          payments: new DrizzleBookingPaymentRepository(db, tenantId, propertyId, actor),
          // I6 slice 8 (BKG-12): the deposit decisions of this property.
          deposits: new DrizzleBookingDepositRepository(db, tenantId, propertyId, actor),
          audit: new PgAuditRecorder(client, this.d),
          outbox: new SchemaOutbox(client, BOOKINGS_SCHEMA, this.d),
          // I7 slice 3 (OQ-342): notice requests leave through this context's outbox in this transaction.
          notifications: new OutboxNotificationRequestWriter(
            new SchemaOutbox(client, BOOKINGS_SCHEMA, this.d),
            BOOKINGS_NOTIFICATION_REQUESTED,
            this.d.ids,
          ),
        });
      } catch (e) {
        mapSqlError(e);
      }
    });
  }
}

/** I7 slice 3 (OQ-342, ADR-0018): the bookings notice request event. */
export const BOOKINGS_NOTIFICATION_REQUESTED = 'bookings.notification.requested.v1';

/** The scheduled jobs' dependencies, without a pool: the transaction is supplied by the caller (ADR-0006). */
export type BookingJobsInfraDeps = Omit<BookingsInfraDeps, 'pool'>;

/** The job repositories and the audit and outbox adapters of one tenant transaction on `tx` (RLS already set). */
export function bookingJobTxOn(tx: Tx, tenantId: string, d: BookingJobsInfraDeps): BookingJobTx {
  return {
    reminders: new DrizzleReminderJobRepository(tx.db, tenantId, null),
    holds: new DrizzleHoldJobRepository(tx.db, tenantId, null),
    // I6 slice 5 (OQ-222, OQ-210): the pending-at-start sweep and the payment decisions its refund-due names an account from.
    pendingStarts: new DrizzlePendingStartJobRepository(tx.db, tenantId, null),
    payments: new DrizzleTenantBookingPaymentReader(tx.db, tenantId),
    // I6 slice 8 (OQ-220): the flag-off deposit sweep and the decisions it writes (system, no user).
    deposits: new DrizzleBookingDepositRepository(tx.db, tenantId, null, null),
    depositSweep: new DrizzleDepositSweepJobRepository(tx.db, tenantId, d.ids),
    audit: new PgAuditRecorder(tx.client, d),
    outbox: new SchemaOutbox(tx.client, BOOKINGS_SCHEMA, d),
  };
}

/** Scheduled jobs on their own tenant transactions (ps_app pool, RLS per tenant, ADR-0004). */
export class PgBookingJobsUnitOfWork implements BookingJobsUnitOfWork {
  constructor(private readonly d: BookingsInfraDeps) {}

  run<T>(tenantId: string, fn: (tx: BookingJobTx) => Promise<T>): Promise<T> {
    return withTenantTransaction(this.d.pool, { tenantId }, (tx) => fn(bookingJobTxOn(tx, tenantId, this.d)));
  }
}

/**
 * Scheduled jobs inside the transaction the worker scheduler already opened for the tenant (the tenant child of a
 * scheduled job runs in one RLS transaction, ADR-0006). Only that tenant can be used.
 */
export class TenantTxBookingJobsUnitOfWork implements BookingJobsUnitOfWork {
  constructor(
    private readonly tx: Tx,
    private readonly d: BookingJobsInfraDeps,
  ) {}

  async run<T>(tenantId: string, fn: (tx: BookingJobTx) => Promise<T>): Promise<T> {
    return fn(bookingJobTxOn(this.tx, tenantId, this.d));
  }
}
