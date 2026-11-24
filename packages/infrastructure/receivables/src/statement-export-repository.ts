import type { StatementExportRepository, StatementExportRow } from '@propsquare/application-receivables';
import type { PoolClient } from '@propsquare/platform';
import type { LocalDate } from '@propsquare/shared-kernel';

interface StatementExportDbRow {
  id: string;
  tenant_id: string;
  property_id: string;
  account_id: string;
  period_from: string;
  period_to: string;
  state: 'requested' | 'rendered';
  pdf_key: string | null;
  rendered_at: Date | null;
  created_at: Date;
  version: number;
}

const COLUMNS = `id, tenant_id, property_id, account_id, period_from::text AS period_from, period_to::text AS period_to,
  state, pdf_key, rendered_at, created_at, version`;

function toRow(r: StatementExportDbRow): StatementExportRow {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    propertyId: r.property_id,
    accountId: r.account_id,
    periodFrom: r.period_from as LocalDate,
    periodTo: r.period_to as LocalDate,
    state: r.state,
    pdfKey: r.pdf_key,
    renderedAt: r.rendered_at,
    createdAt: r.created_at,
    version: r.version,
  };
}

/**
 * I4 slice 7 (BIL-13, migration 0036): the statement exports of one property, on the transaction's own connection. Every
 * statement names the tenant and the property (beside RLS, ADR-0004). An export is inserted once and marked rendered once;
 * nothing deletes it (BR-MNY-03).
 */
export class PgStatementExportRepository implements StatementExportRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorId: string | null,
  ) {}

  async insert(row: StatementExportRow): Promise<void> {
    await this.client.query(
      `INSERT INTO receivables.statement_export (id, tenant_id, property_id, account_id, period_from, period_to, state,
         created_at, updated_at, created_by, updated_by, version)
       VALUES ($1, $2, $3, $4, $5, $6, 'requested', $7, $7, $8, $8, 1)`,
      [
        row.id,
        this.tenantId,
        this.propertyId,
        row.accountId,
        row.periodFrom,
        row.periodTo,
        row.createdAt,
        this.actorId,
      ],
    );
  }

  async get(id: string): Promise<StatementExportRow | null> {
    const { rows } = await this.client.query<StatementExportDbRow>(
      `SELECT ${COLUMNS} FROM receivables.statement_export
        WHERE id = $1 AND tenant_id = $2 AND property_id = $3 AND deleted_at IS NULL`,
      [id, this.tenantId, this.propertyId],
    );
    return rows[0] ? toRow(rows[0]) : null;
  }

  async countRequestedSince(actorId: string, since: Date): Promise<number> {
    const { rows } = await this.client.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.statement_export
        WHERE tenant_id = $1 AND property_id = $2 AND created_by = $3 AND created_at > $4 AND deleted_at IS NULL`,
      [this.tenantId, this.propertyId, actorId, since],
    );
    return Number(rows[0]?.n ?? '0');
  }

  async markRendered(id: string, key: string, renderedAt: Date): Promise<boolean> {
    const { rowCount } = await this.client.query(
      `UPDATE receivables.statement_export
          SET state = 'rendered', pdf_key = $4, rendered_at = $5, updated_at = $5, updated_by = $6, version = version + 1
        WHERE id = $1 AND tenant_id = $2 AND property_id = $3 AND state = 'requested'`,
      [id, this.tenantId, this.propertyId, key, renderedAt, this.actorId],
    );
    return rowCount === 1;
  }
}
