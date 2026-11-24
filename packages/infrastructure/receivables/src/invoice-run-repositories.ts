import type {
  InvoiceRunFilter,
  InvoiceRunItemFilter,
  InvoiceRunItemRepository,
  InvoiceRunItemRow,
  InvoiceRunRepository,
  InvoiceRunRow,
  RunItemPayload,
  RunItemStateName,
} from '@propsquare/application-receivables';
import type { PageRequest, Page } from '@propsquare/application-kernel';
import type { PoolClient } from '@propsquare/platform';
import type { LocalDate } from '@propsquare/shared-kernel';
import { idOfCursor, pageOf } from './invoice-repositories';

/**
 * I4 slice 5 (BIL-05, BIL-08): invoice runs and their items, as the runtime role sees them (RLS on both tables, ADR-0004).
 * Every query names the tenant and the property beside RLS. Money is bigint paise (BR-MNY-01); the item snapshot is JSON
 * with no personal data (0034).
 */

const RUN_COLUMNS = `id, tenant_id, property_id, kind, state, period_start::text AS period_start, period_end::text AS period_end,
  cycle, issue_date::text AS issue_date, due_date::text AS due_date, batch_size, snapshot_hash, item_count, ready_count,
  posted_count, skipped_count, exception_count, total_minor, posted_total_minor, failure_code, ad_hoc_lines, created_at,
  updated_at, created_by, version`;

interface RunDbRow {
  id: string;
  tenant_id: string;
  property_id: string;
  kind: InvoiceRunRow['kind'];
  state: InvoiceRunRow['state'];
  period_start: string | null;
  period_end: string | null;
  cycle: InvoiceRunRow['cycle'];
  issue_date: string | null;
  due_date: string | null;
  batch_size: number;
  snapshot_hash: string;
  item_count: number;
  ready_count: number;
  posted_count: number;
  skipped_count: number;
  exception_count: number;
  total_minor: bigint;
  posted_total_minor: bigint;
  failure_code: string | null;
  ad_hoc_lines: InvoiceRunRow['adHocLines'];
  created_at: Date;
  updated_at: Date;
  created_by: string | null;
  version: number;
}

const toRun = (r: RunDbRow): InvoiceRunRow => ({
  id: r.id,
  tenantId: r.tenant_id,
  propertyId: r.property_id,
  kind: r.kind,
  state: r.state,
  periodStart: (r.period_start as LocalDate | null) ?? null,
  periodEnd: (r.period_end as LocalDate | null) ?? null,
  cycle: r.cycle,
  issueDate: (r.issue_date as LocalDate | null) ?? null,
  dueDate: (r.due_date as LocalDate | null) ?? null,
  batchSize: r.batch_size,
  snapshotHash: r.snapshot_hash,
  itemCount: r.item_count,
  readyCount: r.ready_count,
  postedCount: r.posted_count,
  skippedCount: r.skipped_count,
  exceptionCount: r.exception_count,
  totalMinor: BigInt(r.total_minor),
  postedTotalMinor: BigInt(r.posted_total_minor),
  failureCode: r.failure_code,
  adHocLines: r.ad_hoc_lines,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  createdBy: r.created_by,
  version: r.version,
});

const ITEM_COLUMNS = `id, tenant_id, property_id, run_id, position, subject_kind, subject_id, account_id, state, code,
  warnings, fee_plan_id, fee_plan_version, snapshot, item_hash, total_minor, invoice_id, version`;

interface ItemDbRow {
  id: string;
  tenant_id: string;
  property_id: string;
  run_id: string;
  position: number;
  subject_kind: InvoiceRunItemRow['subjectKind'];
  subject_id: string;
  account_id: string | null;
  state: InvoiceRunItemRow['state'];
  code: string | null;
  warnings: string[];
  fee_plan_id: string | null;
  fee_plan_version: number | null;
  snapshot: RunItemPayload | null;
  item_hash: string;
  total_minor: bigint;
  invoice_id: string | null;
  version: number;
}

const toItem = (r: ItemDbRow): InvoiceRunItemRow => ({
  id: r.id,
  tenantId: r.tenant_id,
  propertyId: r.property_id,
  runId: r.run_id,
  position: r.position,
  subjectKind: r.subject_kind,
  subjectId: r.subject_id,
  accountId: r.account_id,
  state: r.state,
  code: r.code,
  warnings: r.warnings,
  feePlanId: r.fee_plan_id,
  feePlanVersion: r.fee_plan_version,
  snapshot: r.snapshot,
  itemHash: r.item_hash,
  totalMinor: BigInt(r.total_minor),
  invoiceId: r.invoice_id,
  version: r.version,
});

/** Rows per multi-row INSERT of items: bounded statement size for a 5,000-unit run (NFR-02). */
const ITEM_CHUNK = 500;

export class PgInvoiceRunRepository implements InvoiceRunRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorId: string | null,
  ) {}

  async insert(row: InvoiceRunRow, items: readonly InvoiceRunItemRow[]): Promise<void> {
    await this.client.query(
      `INSERT INTO receivables.invoice_run (id, tenant_id, property_id, kind, state, period_start, period_end, cycle,
         issue_date, due_date, batch_size, snapshot_hash, item_count, ready_count, posted_count, skipped_count,
         exception_count, total_minor, failure_code, ad_hoc_lines, created_at, updated_at, created_by, updated_by, version,
         posted_total_minor)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20::jsonb, $21, $21, $22, $22, $23, $24)`,
      [
        row.id,
        this.tenantId,
        this.propertyId,
        row.kind,
        row.state,
        row.periodStart,
        row.periodEnd,
        row.cycle,
        row.issueDate,
        row.dueDate,
        row.batchSize,
        row.snapshotHash,
        row.itemCount,
        row.readyCount,
        row.postedCount,
        row.skippedCount,
        row.exceptionCount,
        row.totalMinor.toString(),
        row.failureCode,
        JSON.stringify(row.adHocLines),
        row.createdAt,
        this.actorId,
        row.version,
        row.postedTotalMinor.toString(),
      ],
    );
    for (let start = 0; start < items.length; start += ITEM_CHUNK) {
      const chunk = items.slice(start, start + ITEM_CHUNK);
      const values: unknown[] = [];
      const tuples = chunk.map((item, i) => {
        // 19 parameters per item; created_by and updated_by share one, created_at and updated_at share one, version is 1.
        values.push(
          item.id,
          this.tenantId,
          this.propertyId,
          row.id,
          item.position,
          item.subjectKind,
          item.subjectId,
          item.accountId,
          item.state,
          item.code,
          [...item.warnings],
          item.feePlanId,
          item.feePlanVersion,
          JSON.stringify(item.snapshot ?? {}),
          item.itemHash,
          item.totalMinor.toString(),
          item.invoiceId,
          this.actorId,
          row.createdAt,
        );
        const p = (k: number) => '$' + String(i * 19 + k + 1);
        const cells = [
          p(0),
          p(1),
          p(2),
          p(3),
          p(4),
          p(5),
          p(6),
          p(7),
          p(8),
          p(9),
          p(10),
          p(11),
          p(12),
          p(13) + '::jsonb',
          p(14),
          p(15) + '::bigint',
          p(16),
          p(17),
          p(17),
          p(18),
          p(18),
          '1',
        ];
        return '(' + cells.join(', ') + ')';
      });
      await this.client.query(
        `INSERT INTO receivables.invoice_run_item (id, tenant_id, property_id, run_id, position, subject_kind, subject_id,
           account_id, state, code, warnings, fee_plan_id, fee_plan_version, snapshot, item_hash, total_minor, invoice_id,
           created_by, updated_by, created_at, updated_at, version)
         VALUES ${tuples.join(', ')}`,
        values,
      );
    }
  }

  async get(id: string, opts: { forUpdate?: boolean } = {}): Promise<InvoiceRunRow | null> {
    const { rows } = await this.client.query<RunDbRow>(
      `SELECT ${RUN_COLUMNS} FROM receivables.invoice_run
        WHERE id = $1 AND tenant_id = $2 AND property_id = $3${opts.forUpdate ? ' FOR UPDATE' : ''}`,
      [id, this.tenantId, this.propertyId],
    );
    return rows[0] ? toRun(rows[0]) : null;
  }

  async liveRecurringFor(periodStart: LocalDate): Promise<InvoiceRunRow | null> {
    const { rows } = await this.client.query<RunDbRow>(
      `SELECT ${RUN_COLUMNS} FROM receivables.invoice_run
        WHERE tenant_id = $1 AND property_id = $2 AND kind = 'recurring' AND period_start = $3
          AND state IN ('previewed', 'awaiting_approval', 'posting', 'failed')`,
      [this.tenantId, this.propertyId, periodStart],
    );
    return rows[0] ? toRun(rows[0]) : null;
  }

  async nonDiscardedRecurringFor(periodStart: LocalDate): Promise<InvoiceRunRow | null> {
    const { rows } = await this.client.query<RunDbRow>(
      `SELECT ${RUN_COLUMNS} FROM receivables.invoice_run
        WHERE tenant_id = $1 AND property_id = $2 AND kind = 'recurring' AND period_start = $3 AND state <> 'discarded'
        ORDER BY created_at DESC, id DESC LIMIT 1`,
      [this.tenantId, this.propertyId, periodStart],
    );
    return rows[0] ? toRun(rows[0]) : null;
  }

  async discardedRecurringCountFor(periodStart: LocalDate): Promise<number> {
    const { rows } = await this.client.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.invoice_run
        WHERE tenant_id = $1 AND property_id = $2 AND kind = 'recurring' AND period_start = $3 AND state = 'discarded'`,
      [this.tenantId, this.propertyId, periodStart],
    );
    return Number(rows[0]?.n ?? 0);
  }

  async page(request: PageRequest, filter: InvoiceRunFilter): Promise<Page<InvoiceRunRow>> {
    const after = idOfCursor(request.cursor);
    const { rows } = await this.client.query<RunDbRow>(
      `SELECT ${RUN_COLUMNS} FROM receivables.invoice_run
        WHERE tenant_id = $1 AND property_id = $2
          AND ($3::uuid IS NULL OR id > $3::uuid)
          AND ($4::text IS NULL OR state = $4)
          AND ($5::text IS NULL OR kind = $5)
        ORDER BY id LIMIT $6`,
      [this.tenantId, this.propertyId, after, filter.state ?? null, filter.kind ?? null, request.limit + 1],
    );
    return pageOf(rows, request.limit, toRun);
  }

  async update(row: InvoiceRunRow, expectedVersion: number): Promise<boolean> {
    const { rowCount } = await this.client.query(
      `UPDATE receivables.invoice_run
          SET state = $4, issue_date = $5, due_date = $6, item_count = $7, ready_count = $8, posted_count = $9,
              skipped_count = $10, exception_count = $11, total_minor = $12, failure_code = $13,
              posted_total_minor = $15, updated_at = now(), updated_by = $14, version = version + 1
        WHERE id = $1 AND tenant_id = $2 AND property_id = $3 AND version = $16`,
      [
        row.id,
        this.tenantId,
        this.propertyId,
        row.state,
        row.issueDate,
        row.dueDate,
        row.itemCount,
        row.readyCount,
        row.postedCount,
        row.skippedCount,
        row.exceptionCount,
        row.totalMinor.toString(),
        row.failureCode,
        this.actorId,
        row.postedTotalMinor.toString(),
        expectedVersion,
      ],
    );
    return rowCount === 1;
  }
}

export class PgInvoiceRunItemRepository implements InvoiceRunItemRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorId: string | null,
  ) {}

  async page(request: PageRequest, runId: string, filter: InvoiceRunItemFilter): Promise<Page<InvoiceRunItemRow>> {
    const after = idOfCursor(request.cursor);
    const { rows } = await this.client.query<ItemDbRow>(
      `SELECT ${ITEM_COLUMNS} FROM receivables.invoice_run_item
        WHERE tenant_id = $1 AND property_id = $2 AND run_id = $3
          AND ($4::uuid IS NULL OR id > $4::uuid)
          AND ($5::text IS NULL OR state = $5)
          AND ($6::text IS NULL OR code = $6)
        ORDER BY id LIMIT $7`,
      [this.tenantId, this.propertyId, runId, after, filter.state ?? null, filter.code ?? null, request.limit + 1],
    );
    return pageOf(rows, request.limit, toItem);
  }

  async firstOf(runId: string, limit: number): Promise<InvoiceRunItemRow[]> {
    const { rows } = await this.client.query<ItemDbRow>(
      `SELECT ${ITEM_COLUMNS} FROM receivables.invoice_run_item
        WHERE tenant_id = $1 AND property_id = $2 AND run_id = $3 ORDER BY position LIMIT $4`,
      [this.tenantId, this.propertyId, runId, limit],
    );
    return rows.map(toItem);
  }

  async readyAfter(runId: string, afterPosition: number, limit: number): Promise<InvoiceRunItemRow[]> {
    const { rows } = await this.client.query<ItemDbRow>(
      `SELECT ${ITEM_COLUMNS} FROM receivables.invoice_run_item
        WHERE tenant_id = $1 AND property_id = $2 AND run_id = $3 AND state = 'ready' AND position > $4
        ORDER BY position LIMIT $5`,
      [this.tenantId, this.propertyId, runId, afterPosition, limit],
    );
    return rows.map(toItem);
  }

  async decide(
    items: readonly {
      readonly id: string;
      readonly state: 'posted' | 'skipped' | 'exception';
      readonly accountId: string | null;
      readonly invoiceId: string | null;
      readonly code: string | null;
    }[],
  ): Promise<void> {
    for (const item of items) {
      const { rowCount } = await this.client.query(
        `UPDATE receivables.invoice_run_item
            SET state = $4, account_id = COALESCE(account_id, $5), invoice_id = $6, code = $7,
                updated_at = now(), updated_by = $8, version = version + 1
          WHERE id = $1 AND tenant_id = $2 AND property_id = $3 AND state = 'ready'`,
        [item.id, this.tenantId, this.propertyId, item.state, item.accountId, item.invoiceId, item.code, this.actorId],
      );
      if (rowCount !== 1) throw new Error('a run item was decided by another transaction (BIL-05)');
    }
  }

  /** A1: the sum of the invoices a run posted (the invoices that carry its run id), in paise. */
  async postedTotalOf(runId: string): Promise<bigint> {
    const { rows } = await this.client.query<{ s: string }>(
      `SELECT COALESCE(sum(total_minor), 0)::text AS s FROM receivables.invoice
        WHERE tenant_id = $1 AND property_id = $2 AND run_id = $3`,
      [this.tenantId, this.propertyId, runId],
    );
    return BigInt(rows[0]?.s ?? '0');
  }

  async countsOf(runId: string): Promise<Record<RunItemStateName, number>> {
    const { rows } = await this.client.query<{ state: RunItemStateName; n: string }>(
      `SELECT state, count(*)::text AS n FROM receivables.invoice_run_item
        WHERE tenant_id = $1 AND property_id = $2 AND run_id = $3 GROUP BY state`,
      [this.tenantId, this.propertyId, runId],
    );
    const out: Record<RunItemStateName, number> = { ready: 0, posted: 0, skipped: 0, exception: 0 };
    for (const r of rows) out[r.state] = Number(r.n);
    return out;
  }
}
