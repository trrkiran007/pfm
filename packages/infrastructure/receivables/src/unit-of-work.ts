import {
  OutboxNotificationRequestWriter,
  abort,
  appError,
  AppErrorCodes,
  CONTENTION_DETAIL,
  type EventOutbox,
  type OutboxEvent,
} from '@propsquare/application-kernel';
import type {
  ReceivablesScope,
  ReceivablesTx,
  ReceivablesUnitOfWork,
  StoredIdempotency,
} from '@propsquare/application-receivables';
import { PgAuditRecorder } from '@propsquare/infrastructure-audit';
import {
  appendOutboxEvent,
  PgIdempotencyLedger,
  withRequestTransaction,
  type Pool,
  type PoolClient,
  type Tx,
  withTenantTransaction,
} from '@propsquare/platform';
import { domainError, type Clock, type IdGenerator } from '@propsquare/shared-kernel';
import { ReceivablesErrorCodes } from '@propsquare/domain-receivables';
import { PgCollectionsReader } from './collections-repository';
import {
  PgAccountRepository,
  PgCreditRepository,
  PgBookingChargeRepository,
  PgInvoiceRepository,
  PgLedgerRepository,
  PgNumbering,
  PgOpeningImportRepository,
  SubjectBillToSeal,
} from './invoice-repositories';
import {
  DrizzleAssignmentRepository,
  DrizzleChargeHeadRepository,
  DrizzleFeePlanRepository,
} from './catalogue-repositories';
import { PgInvoiceRunItemRepository, PgInvoiceRunRepository } from './invoice-run-repositories';
import { PgParkingBillingRepository } from './parking-billing-repository';
import { credentialInTenant, PgGatewayCredentialRepository, PgPaymentSettingsRepository } from './payment-repositories';
import { PgReceiptReprintRepository, PgSettlementRepository } from './p1-repositories';
import { PgPaymentRepository, PgReceiptRepository } from './offline-payment-repositories';
import { PgStatementExportRepository } from './statement-export-repository';
import { PgGatewayEventRepository } from './gateway-events';
import { PgDocumentTemplateRepository, PgReceiptDocumentRepository } from './document-repositories';
import { PgReconciliationFindingRepository, PgReconciliationReader } from './reconciliation-repositories';
import {
  DrizzleChangeUsageRepository,
  DrizzleEntityRepository,
  DrizzleNumberSeriesRepository,
  DrizzlePrefixRepository,
  DrizzleSettingsRepository,
} from './repositories';

export const RECEIVABLES_SCHEMA = 'receivables';
/** I7 slice 3 (OQ-342, ADR-0018): the receivables notice request event. */
export const RECEIVABLES_NOTIFICATION_REQUESTED = 'receivables.notification.requested.v1';
/** ADR-0007 retention of idempotency claims: a repeated key after a day is a new request. */
export const RECEIVABLES_IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1000;

export interface ReceivablesInfraDeps {
  readonly pool: Pool;
  /** The audit key (AUDIT_KEK) of the PII side-car (ADR-0014). The receivables key belongs to the bank vault alone. */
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
    await appendOutboxEvent(this.client, this.schema, event, this.deps);
  }
}

/** The series' unique constraints (OQ-01, OQ-69), reported by the field they decide (never by a constraint name). */
const UNIQUE_CONFLICTS: Readonly<Record<string, { field: string; message: string }>> = {
  number_series_prefix_per_registration: {
    field: 'prefix',
    message: 'This prefix is already used for this tax registration and financial year',
  },
  number_series_one_per_year: {
    field: 'financialYear',
    message: 'This financial year of the series is already open',
  },
};

const SQLSTATE_RE = /^[0-9A-Z]{5}$/;
/** m5: the messages of the invoice guard, which refuses every change to a cancelled invoice and every line of a non-draft. */
const FIXED_INVOICE = /cancelled is terminal|immutable|lines are fixed|cannot return to draft/;

/** m8: a receivables transaction waits at most this long for a row lock; a longer wait is a retryable conflict. */
export const RECEIVABLES_LOCK_TIMEOUT_MS = 2_000;

/** Database answers a use case reports as domain answers instead of 500s (ADR-0007). Anything else rethrows, redacted. */
function mapSqlError(e: unknown): never {
  const top = e as { code?: string; constraint?: string; message?: string; cause?: unknown };
  const cause = (top.cause ?? {}) as { code?: string; constraint?: string };
  const code = top.code ?? cause.code;
  const constraint = top.constraint ?? cause.constraint;
  // Two live collecting entities would overlap (OQ-67): the change is pending, not a server error.
  if (code === '23P01' && constraint === 'collecting_entity_no_overlap')
    abort(
      domainError(ReceivablesErrorCodes.ENTITY_CHANGE_PENDING, 'A collecting entity change overlaps another period'),
    );
  // I4 slice 5 (BR-BIL-01, OQ-03): one live recurring run per period is RUN_EXISTS (409); a recurring invoice that the
  // unique index or the overlap exclusion refuses is ALREADY_INVOICED, which the poster turns into a skipped item.
  if (code === '23505' && constraint === 'invoice_run_one_live_recurring')
    abort(domainError(ReceivablesErrorCodes.RUN_EXISTS, 'A recurring run of this period is already live (BR-BIL-01)'));
  if (
    (code === '23505' || code === '23P01') &&
    (constraint === 'invoice_recurring_once' || constraint === 'invoice_recurring_no_overlap')
  )
    abort(
      domainError(ReceivablesErrorCodes.ALREADY_INVOICED, 'The account is already invoiced for this plan and period'),
    );
  // I6 slice 4 (OQ-247): a racing first order of a booking met the one-live-order index; the order command replays the kept
  // payment when it sees this constraint named.
  if (code === '23505' && constraint === 'payment_one_live_booking_order')
    abort(
      appError(AppErrorCodes.CONFLICT, 'The payment of this booking is already open', [
        { constraint: 'payment_one_live_booking_order' },
      ]),
    );
  if (code === '23505') {
    const known = UNIQUE_CONFLICTS[constraint ?? ''];
    abort(
      appError(
        AppErrorCodes.CONFLICT,
        known?.message ?? 'A record with this value already exists',
        known ? [{ field: known.field }] : [],
      ),
    );
  }
  // I4 slice 5 (OQ-66, BIL-05): a run or an item that is fixed refuses the change as a state conflict, never a 500.
  if (
    code === '23514' &&
    /run is fixed|run item content is fixed|decided invoice run item is fixed/.test(top.message ?? '')
  )
    abort(appError(AppErrorCodes.INVALID_STATE, 'The invoice run is fixed: its content cannot change (OQ-66)'));
  // m5 / BIL-09: the database refuses a change to a fixed invoice (its guard or its paid check): a 409, never a 500.
  if (code === '23514' && (constraint === 'invoice_cancelled_unpaid' || FIXED_INVOICE.test(top.message ?? '')))
    abort(
      appError(
        AppErrorCodes.INVALID_STATE,
        'The invoice is fixed: a posted or cancelled invoice cannot change (BIL-09)',
      ),
    );
  // m5 / OQ-72: an exclusion of a period (a recurring overlap) is a conflict for the caller, not a server error.
  if (code === '23P01')
    abort(appError(AppErrorCodes.CONFLICT, 'The period overlaps another period of this account (OQ-72)'));
  // M1: a check on an invoice line that the application did not refuse first is a stable 400, never a storage failure.
  if (code === '23514' && (constraint ?? '').startsWith('invoice_line'))
    abort(appError(AppErrorCodes.VALIDATION_FAILED, 'An invoice line fails its rule', []));
  // A2: a serialization failure or a deadlock is contention: the job may retry it (the marker), the API answers 409.
  if (code === '40001' || code === '40P01')
    abort(
      domainError(AppErrorCodes.CONFLICT, 'A concurrent change collided with this one; reload and retry', [
        CONTENTION_DETAIL,
      ]),
    );
  // m8: the row is held by another change (lock_timeout); the caller may retry, so it is a 409, never a 500.
  if (code === '55P03')
    abort(
      domainError(AppErrorCodes.CONFLICT, 'The record is being changed by someone else; reload and retry', [
        CONTENTION_DETAIL,
      ]),
    );
  // RWA-01 / CLAUDE.md section 10: the driver's error holds the parameters and the failing row, and the API logs what
  // it catches. Only the SQLSTATE and the constraint go on.
  if ('query' in top || (typeof code === 'string' && SQLSTATE_RE.test(code)))
    throw new Error(
      `receivables storage failure (${code ?? 'no SQLSTATE'}${constraint ? `, constraint ${constraint}` : ''})`,
    );
  throw e;
}

/** The SQL error mapping, exposed for the tests that prove each mapping (not used by the use cases). */
export const mapSqlErrorForTest = (e: unknown): never => mapSqlError(e);

/** Every receivables unit of work is one PostgreSQL transaction with the RLS context of its scope (ADR-0004). */
export class PgReceivablesUnitOfWork implements ReceivablesUnitOfWork {
  constructor(private readonly d: ReceivablesInfraDeps) {}

  /** Read-only lookup of a key's claim before any transaction opens (same key layout as the platform ledger). */
  /** I4 slice 6 (BIL-06): the properties of the tenant with billing set up (a tenant-scoped read, no property context). */
  async billingPropertyIds(tenantId: string): Promise<string[]> {
    return withTenantTransaction(this.d.pool, { tenantId }, async ({ client }) => {
      const { rows } = await client.query<{ property_id: string }>(
        `SELECT property_id FROM receivables.property_billing WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY property_id`,
        [tenantId],
      );
      return rows.map((r) => r.property_id);
    });
  }

  /** I4 slice 6 (BIL-05, R-02): the tenant's runs still posting and not updated since the instant (a tenant-scoped read). */
  async stalePostingRuns(
    tenantId: string,
    updatedBefore: Date,
  ): Promise<{ readonly id: string; readonly propertyId: string; readonly version: number }[]> {
    return withTenantTransaction(this.d.pool, { tenantId }, async ({ client }) => {
      const { rows } = await client.query<{ id: string; property_id: string; version: number }>(
        `SELECT id, property_id, version FROM receivables.invoice_run
          WHERE tenant_id = $2 AND state = 'posting' AND updated_at < $1 ORDER BY updated_at, id LIMIT 200`,
        [updatedBefore, tenantId],
      );
      return rows.map((r) => ({ id: r.id, propertyId: r.property_id, version: r.version }));
    });
  }

  /** I5 slice 4 fix (OQ-143, ADR-0016): the webhook's one lookup, in a transaction whose RLS context names the tenant. */
  async gatewayCredentialInTenant(tenantId: string, credentialId: string) {
    return withTenantTransaction(this.d.pool, { tenantId }, ({ client }) =>
      credentialInTenant(client, tenantId, credentialId),
    );
  }

  /** I5 slice 4 fix (OQ-141): the tenant's online payments still initiated, created before the instant (a tenant-scoped read). */
  async initiatedOnlineOrders(
    tenantId: string,
    createdBefore: Date,
    limit: number,
  ): Promise<{ readonly id: string; readonly propertyId: string }[]> {
    return withTenantTransaction(this.d.pool, { tenantId }, async ({ client }) => {
      const { rows } = await client.query<{ id: string; property_id: string }>(
        `SELECT id, property_id FROM receivables.payment
          WHERE tenant_id = $1 AND channel = 'online' AND state = 'initiated' AND created_at < $2 AND deleted_at IS NULL
          ORDER BY created_at, id LIMIT $3`,
        [tenantId, createdBefore, limit],
      );
      return rows.map((r) => ({ id: r.id, propertyId: r.property_id }));
    });
  }

  /** I5 slice 4 fix (OQ-143, NFR-13): the tenant's signed events unprocessed since before the instant, per property. */
  async unprocessedGatewayEvents(
    tenantId: string,
    receivedBefore: Date,
  ): Promise<{ readonly propertyId: string; readonly count: number; readonly oldestReceivedAt: Date }[]> {
    return withTenantTransaction(this.d.pool, { tenantId }, async ({ client }) => {
      const { rows } = await client.query<{ property_id: string; n: string; oldest: Date }>(
        `SELECT property_id, count(*)::text AS n, min(received_at) AS oldest FROM receivables.gateway_event
          WHERE tenant_id = $1 AND signature_valid AND processed_at IS NULL AND received_at < $2
          GROUP BY property_id ORDER BY property_id`,
        [tenantId, receivedBefore],
      );
      return rows.map((r) => ({ propertyId: r.property_id, count: Number(r.n), oldestReceivedAt: r.oldest }));
    });
  }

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
          `SELECT request_hash, status_code, response, created_at FROM receivables.idempotency_key WHERE tenant_id = $1 AND key = $2`,
          [scope.tenantId, `${actorId}:${key}`],
        );
        const row = rows[0];
        if (!row) return null;
        if (this.d.clock.now().getTime() - new Date(row.created_at).getTime() >= RECEIVABLES_IDEMPOTENCY_RETENTION_MS)
          return null;
        return { requestHash: row.request_hash, statusCode: row.status_code, response: row.response };
      },
    );
  }

  run<T>(scope: ReceivablesScope, fn: (tx: ReceivablesTx) => Promise<T>): Promise<T> {
    const { tenantId, propertyId } = scope;
    const actor = scope.userId ?? null;
    return withRequestTransaction(this.d.pool, { tenantId, propertyId, userId: actor }, async ({ client, db }) => {
      // m8: a bounded lock wait, transaction-local (the constant is numeric, never caller input).
      await client.query(`SET LOCAL lock_timeout = '${RECEIVABLES_LOCK_TIMEOUT_MS}ms'`);
      try {
        return await fn(this.txOf(client, db, tenantId, propertyId, actor));
      } catch (e) {
        mapSqlError(e);
      }
    });
  }

  /**
   * I4 slice 5 (m1, OQ-66): the planning reads of a run in one REPEATABLE READ transaction, so the assignments, plans,
   * lines, heads, settings and existing invoices describe one moment. The transaction is read-only by construction.
   */
  async snapshot<T>(scope: ReceivablesScope, fn: (tx: ReceivablesTx) => Promise<T>): Promise<T> {
    const { tenantId, propertyId } = scope;
    const actor = scope.userId ?? null;
    // m13: the RLS context and the transaction come from the platform helper (transaction-local settings, bound values).
    return withRequestTransaction(
      this.d.pool,
      { tenantId, propertyId, userId: actor, snapshot: 'repeatable_read_read_only' },
      async ({ client, db }) => {
        try {
          await client.query(`SET LOCAL lock_timeout = '${RECEIVABLES_LOCK_TIMEOUT_MS}ms'`);
          return await fn(this.txOf(client, db, tenantId, propertyId, actor));
        } catch (e) {
          mapSqlError(e);
        }
      },
    );
  }

  private txOf(
    client: PoolClient,
    db: Tx['db'],
    tenantId: string,
    propertyId: string,
    actor: string | null,
  ): ReceivablesTx {
    let savepoints = 0;
    return {
      idempotency: new PgIdempotencyLedger(client, {
        schema: RECEIVABLES_SCHEMA,
        retentionMs: RECEIVABLES_IDEMPOTENCY_RETENTION_MS,
      }),
      entities: new DrizzleEntityRepository(db, tenantId, propertyId, actor),
      series: new DrizzleNumberSeriesRepository(db, tenantId, propertyId, actor),
      prefixes: new DrizzlePrefixRepository(db, tenantId, propertyId),
      settings: new DrizzleSettingsRepository(db, tenantId, propertyId, this.d.ids, actor),
      usage: new DrizzleChangeUsageRepository(db, tenantId, propertyId),
      audit: new PgAuditRecorder(client, this.d),
      outbox: new SchemaOutbox(client, RECEIVABLES_SCHEMA, this.d),
      // I7 slice 3 (OQ-342): notice requests leave through this context's outbox in this transaction.
      notifications: new OutboxNotificationRequestWriter(
        new SchemaOutbox(client, RECEIVABLES_SCHEMA, this.d),
        RECEIVABLES_NOTIFICATION_REQUESTED,
        this.d.ids,
      ),
      accounts: new PgAccountRepository(client, this.d.ids, tenantId, propertyId, actor),
      invoices: new PgInvoiceRepository(client, tenantId, propertyId, actor),
      statementExports: new PgStatementExportRepository(client, tenantId, propertyId, actor),
      parkingBilling: new PgParkingBillingRepository(client, tenantId, propertyId, actor),
      paymentSettings: new PgPaymentSettingsRepository(client, tenantId, propertyId, actor),
      gatewayCredentials: new PgGatewayCredentialRepository(client, tenantId, propertyId, actor),
      payments: new PgPaymentRepository(client, tenantId, propertyId, actor),
      receipts: new PgReceiptRepository(client, tenantId, propertyId, actor),
      // I5 slice 7 (PAY-10, migration 0077): the day's collection facts in one statement.
      collections: new PgCollectionsReader(client, tenantId, propertyId),
      gatewayEvents: new PgGatewayEventRepository(client, tenantId, propertyId, actor),
      // I5 slice 6 (RCT-01, RCT-04, migrations 0072 and 0073).
      documentTemplates: new PgDocumentTemplateRepository(client, this.d.ids, tenantId, propertyId, actor),
      receiptDocuments: new PgReceiptDocumentRepository(client, tenantId, propertyId, actor),
      // I5 slice 9 (PAY-11, RCT-07, migrations 0081 and 0082).
      settlements: new PgSettlementRepository(client, tenantId, propertyId, actor),
      receiptReprints: new PgReceiptReprintRepository(client, tenantId, propertyId, actor),
      renderClaims: {
        take: async ({ consumer, subjectId, ownerId, leaseUntil, now }) => {
          // The claim is taken when it is free or its lease has lapsed by the injected clock (never the database clock).
          const { rows } = await client.query(
            `INSERT INTO receivables.render_claim (id, tenant_id, property_id, consumer, subject_id, owner_id, lease_expires_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (tenant_id, property_id, consumer, subject_id)
             DO UPDATE SET owner_id = EXCLUDED.owner_id, lease_expires_at = EXCLUDED.lease_expires_at
               WHERE receivables.render_claim.lease_expires_at <= $8
             RETURNING id`,
            [this.d.ids.next(), tenantId, propertyId, consumer, subjectId, ownerId, leaseUntil, now],
          );
          return rows.length === 1;
        },
        holds: async ({ consumer, subjectId, ownerId }) => {
          // F2: the claim is still this owner's (a lapsed lease another render took over is not).
          const { rows } = await client.query(
            `SELECT 1 FROM receivables.render_claim
              WHERE tenant_id = $1 AND property_id = $2 AND consumer = $3 AND subject_id = $4 AND owner_id = $5`,
            [tenantId, propertyId, consumer, subjectId, ownerId],
          );
          return rows.length === 1;
        },
        release: async ({ consumer, subjectId, ownerId }) => {
          await client.query(
            `DELETE FROM receivables.render_claim
              WHERE tenant_id = $1 AND property_id = $2 AND consumer = $3 AND subject_id = $4 AND owner_id = $5`,
            [tenantId, propertyId, consumer, subjectId, ownerId],
          );
        },
      },
      ledger: new PgLedgerRepository(client, this.d.ids, tenantId, propertyId, actor),
      numbering: new PgNumbering(client, tenantId, propertyId),
      billTo: new SubjectBillToSeal(client, this.d.kek, tenantId),
      credit: new PgCreditRepository(client, this.d.ids, tenantId, propertyId, actor),
      // I6 slice 4 (OQ-229, migration 0095): the charge snapshots of paid bookings.
      bookingCharges: new PgBookingChargeRepository(client, this.d.ids, tenantId, propertyId, actor),
      openings: new PgOpeningImportRepository(client, this.d.ids, tenantId, propertyId, actor),
      chargeHeads: new DrizzleChargeHeadRepository(db, tenantId, propertyId, actor),
      feePlans: new DrizzleFeePlanRepository(db, tenantId, propertyId, actor),
      assignments: new DrizzleAssignmentRepository(db, tenantId, propertyId, actor),
      runs: new PgInvoiceRunRepository(client, tenantId, propertyId, actor),
      runItems: new PgInvoiceRunItemRepository(client, tenantId, propertyId, actor),
      reconciliation: new PgReconciliationReader(client, tenantId, propertyId),
      findings: new PgReconciliationFindingRepository(client, this.d.ids, tenantId, propertyId),
      inbox: {
        seen: async (consumer, eventId) => {
          const { rows } = await client.query(
            `SELECT 1 FROM receivables.inbox_event WHERE consumer = $1 AND event_id = $2`,
            [consumer, eventId],
          );
          return rows.length > 0;
        },
        record: async (consumer, eventId, tid) => {
          await client.query(
            `INSERT INTO receivables.inbox_event (consumer, event_id, tenant_id) VALUES ($1, $2, $3)
                 ON CONFLICT (consumer, event_id) DO NOTHING`,
            [consumer, eventId, tid],
          );
        },
        lock: async (subject) => {
          await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [subject]);
        },
      },
      savepoint: async (fn) => {
        savepoints += 1;
        const name = 'sp_' + String(savepoints);
        await client.query(`SAVEPOINT ${name}`);
        try {
          const result = await fn();
          await client.query(`RELEASE SAVEPOINT ${name}`);
          return result;
        } catch (e) {
          await client.query(`ROLLBACK TO SAVEPOINT ${name}`).catch(() => undefined);
          return mapSqlError(e);
        }
      },
    };
  }
}
