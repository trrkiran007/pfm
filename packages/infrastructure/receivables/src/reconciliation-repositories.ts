import type {
  ReconciliationFinding,
  ReconciliationFindingRepository,
  ReconciliationReader,
} from '@propsquare/application-receivables';
import type { PoolClient } from '@propsquare/platform';
import type { IdGenerator, LocalDate } from '@propsquare/shared-kernel';

/**
 * I4 slice 6 (R-01): the reconciliation's reads, each a plain query of the property's own rows (RLS applies on top of the
 * explicit tenant and property filter). Nothing here writes a business row.
 */
export class PgReconciliationReader implements ReconciliationReader {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly propertyId: string,
  ) {}

  async accounts() {
    const { rows } = await this.client.query<{ id: string; balance: string; advance: string }>(
      `SELECT id, balance_minor::text AS balance, advance_balance_minor::text AS advance
         FROM receivables.billable_account WHERE tenant_id = $1 AND property_id = $2 ORDER BY id`,
      [this.tenantId, this.propertyId],
    );
    return rows.map((r) => ({ id: r.id, balanceMinor: BigInt(r.balance), advanceBalanceMinor: BigInt(r.advance) }));
  }

  async ledgerRows() {
    const { rows } = await this.client.query<{ account_id: string; seq: number; bd: string; ad: string }>(
      `SELECT account_id, seq, balance_delta::text AS bd, advance_delta::text AS ad
         FROM receivables.ledger_entry WHERE tenant_id = $1 AND property_id = $2 ORDER BY account_id, seq`,
      [this.tenantId, this.propertyId],
    );
    return rows.map((r) => ({
      accountId: r.account_id,
      seq: r.seq,
      balanceDelta: BigInt(r.bd),
      advanceDelta: BigInt(r.ad),
    }));
  }

  async invoices() {
    const { rows } = await this.client.query<{ id: string; paid: string; applied: string }>(
      // I5 slice 2 (OQ-114): an invoice's paid amount is its net credit applications plus its effective payment allocations
      // (a provisional cheque allocation, OQ-05, changes nothing paid).
      `SELECT i.id, i.amount_paid_minor::text AS paid,
              (coalesce((SELECT sum(c.amount_minor) FROM receivables.credit_application c
                          WHERE c.tenant_id = i.tenant_id AND c.property_id = i.property_id AND c.invoice_id = i.id), 0)
             + coalesce((SELECT sum(a.amount_minor) FROM receivables.payment_allocation a
                          WHERE a.tenant_id = i.tenant_id AND a.property_id = i.property_id AND a.invoice_id = i.id
                            AND NOT a.provisional), 0))::text AS applied
         FROM receivables.invoice i WHERE i.tenant_id = $1 AND i.property_id = $2 ORDER BY i.id`,
      [this.tenantId, this.propertyId],
    );
    return rows.map((r) => ({ id: r.id, amountPaidMinor: BigInt(r.paid), appliedMinor: BigInt(r.applied) }));
  }

  async series() {
    const { rows } = await this.client.query<{
      id: string;
      next_number: number;
      start_number: number;
      numbers: number[] | null;
    }>(
      // I5 slice 2 (RCT-02): a series numbers invoices or receipts; both documents' sequences are read.
      `SELECT s.id, s.next_number, s.start_number,
              array_agg(d.sequence_no ORDER BY d.sequence_no) FILTER (WHERE d.sequence_no IS NOT NULL) AS numbers
         FROM receivables.number_series s
         LEFT JOIN (
           SELECT i.number_series_id, i.sequence_no FROM receivables.invoice i WHERE i.tenant_id = $1 AND i.property_id = $2
           UNION ALL
           SELECT r.number_series_id, r.sequence_no FROM receivables.receipt r WHERE r.tenant_id = $1 AND r.property_id = $2
         ) d ON d.number_series_id = s.id
        WHERE s.tenant_id = $1 AND s.property_id = $2
        GROUP BY s.id, s.next_number, s.start_number ORDER BY s.id`,
      [this.tenantId, this.propertyId],
    );
    return rows.map((r) => ({
      id: r.id,
      nextNumber: r.next_number,
      startNumber: r.start_number,
      numbers: (r.numbers ?? []).map(Number),
    }));
  }

  async payments() {
    // Architect m4 (F9): effective allocations net of reversals, the payment's overpayment lots and its receipts.
    const { rows } = await this.client.query<{
      id: string;
      state: string;
      posted: boolean;
      amount: string;
      allocated: string;
      advance: string;
      receipts: number;
      mode: string;
      credit_on_receipt: boolean | null;
      receipt_state: string | null;
      provisional: string;
    }>(
      // I5 slice 3 (OQ-05, PAY-05): a lot reversed by a bounce no longer counts; the mode and the cheque's credit-on-receipt
      // snapshot tell the check whether the money is in effect.
      `SELECT p.id, p.state, (p.posted_at IS NOT NULL) AS posted, p.amount_minor::text AS amount, p.mode, p.credit_on_receipt,
              coalesce((SELECT sum(a.amount_minor) FROM receivables.payment_allocation a
                         WHERE a.tenant_id = p.tenant_id AND a.property_id = p.property_id AND a.payment_id = p.id
                           AND NOT a.provisional), 0)::text AS allocated,
              coalesce((SELECT sum(l.original_minor - coalesce((SELECT sum(v.amount_minor)
                                                                  FROM receivables.advance_credit_reversal v
                                                                 WHERE v.lot_id = l.id), 0))
                          FROM receivables.advance_credit l
                         WHERE l.tenant_id = p.tenant_id AND l.property_id = p.property_id AND l.origin = 'payment_overpayment'
                           AND l.ref_type = 'payment' AND l.ref_id = p.id), 0)::text AS advance,
              (SELECT count(*) FROM receivables.receipt r
                WHERE r.tenant_id = p.tenant_id AND r.property_id = p.property_id AND r.payment_id = p.id)::int AS receipts,
              (SELECT min(r.state) FROM receivables.receipt r
                WHERE r.tenant_id = p.tenant_id AND r.property_id = p.property_id AND r.payment_id = p.id) AS receipt_state,
              coalesce((SELECT sum(a.amount_minor) FROM receivables.payment_allocation a
                         WHERE a.tenant_id = p.tenant_id AND a.property_id = p.property_id AND a.payment_id = p.id
                           AND a.provisional), 0)::text AS provisional
         FROM receivables.payment p WHERE p.tenant_id = $1 AND p.property_id = $2 ORDER BY p.id`,
      [this.tenantId, this.propertyId],
    );
    return rows.map((r) => ({
      id: r.id,
      state: r.state,
      posted: r.posted,
      amountMinor: BigInt(r.amount),
      allocatedMinor: BigInt(r.allocated),
      advanceMinor: BigInt(r.advance),
      receipts: r.receipts,
      mode: r.mode,
      creditOnReceipt: r.credit_on_receipt,
      // Architect m4 (fix pass): the receipt's state and the live provisional allocations net of reversals.
      receiptState: r.receipt_state,
      liveProvisionalMinor: BigInt(r.provisional),
    }));
  }

  async runs() {
    const { rows } = await this.client.query<{
      id: string;
      state: string;
      posted_count: number;
      posted_total: string;
      invoice_count: string;
      invoice_total: string;
    }>(
      `SELECT r.id, r.state, r.posted_count, r.posted_total_minor::text AS posted_total,
              (SELECT count(*) FROM receivables.invoice i WHERE i.run_id = r.id)::text AS invoice_count,
              (SELECT coalesce(sum(i.total_minor), 0) FROM receivables.invoice i WHERE i.run_id = r.id)::text AS invoice_total
         FROM receivables.invoice_run r WHERE r.tenant_id = $1 AND r.property_id = $2 ORDER BY r.id`,
      [this.tenantId, this.propertyId],
    );
    return rows.map((r) => ({
      id: r.id,
      state: r.state,
      postedCount: r.posted_count,
      postedTotalMinor: BigInt(r.posted_total),
      invoiceCount: Number(r.invoice_count),
      invoiceTotalMinor: BigInt(r.invoice_total),
    }));
  }
}

/** R-01: the findings table, written with one statement; the unique key of the day makes a repeated check a no-op. */
export class PgReconciliationFindingRepository implements ReconciliationFindingRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly ids: IdGenerator,
    private readonly tenantId: string,
    private readonly propertyId: string,
  ) {}

  async insert(checkDate: LocalDate, finding: ReconciliationFinding): Promise<string | null> {
    const id = this.ids.next();
    const { rows } = await this.client.query<{ id: string }>(
      `INSERT INTO receivables.reconciliation_finding
         (id, tenant_id, property_id, check_date, kind, subject_kind, subject_id, expected, actual)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT DO NOTHING RETURNING id`,
      [
        id,
        this.tenantId,
        this.propertyId,
        checkDate,
        finding.kind,
        finding.subjectKind,
        finding.subjectId,
        finding.expected,
        finding.actual,
      ],
    );
    return rows.length === 1 ? id : null;
  }
}
