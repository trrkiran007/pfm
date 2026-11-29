import type { CollectionsReader } from '@propsquare/application-receivables';
import type { CollectionMode, CollectionPaymentFact, PaymentState } from '@propsquare/domain-receivables';
import type { PoolClient } from '@propsquare/platform';
import type { LocalDate } from '@propsquare/shared-kernel';

interface FactDbRow {
  id: string;
  channel: 'offline' | 'online';
  mode: CollectionMode;
  state: PaymentState;
  amount_minor: bigint;
  recorded_by: string | null;
  pending_since: Date | null;
  rejected_at: Date | null;
  issue_date: string | null;
  cancelled_on: string | null;
}

/**
 * I5 slice 7 (PAY-10, OQ-99, BR-MNY-06; migrations 0077, 0078; fix pass OQ-169, OQ-173): the payments that may figure in one
 * property-local day's collection summary, in one statement on the transaction's own connection, naming the tenant and the
 * property beside RLS (ADR-0004). Three candidate sets:
 * - receipts issued on the day (the stored issue day, the posting day, ADR-0015 E);
 * - receipts cancelled on the day: the stored cancellation day (0078, the posting gate's day). A receipt cancelled before 0078
 *   has none stored; its day is read from its reversal or bounce ledger entry (the same business date), and only for a bounce
 *   that left no ledger entry (credit on receipt off) from the cancellation instant in the property zone;
 * - payments that waited for confirmation (an approval of kind cash_limit or backdate, OQ-07) recorded before the day's end and
 *   not decided long before its start, with the start of the wait (the record instant) and the rejection instant from the
 *   stored approval rows (decisions are fixed once given), so a past day's pending list is reproducible (OQ-169).
 * The day's instants are the property day in its zone (`date::timestamp AT TIME ZONE zone`), never the database day. Dates
 * are read with `to_char(..., 'YYYY-MM-DD')` (architect m8). The domain applies the rule to what this returns.
 */
export class PgCollectionsReader implements CollectionsReader {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly propertyId: string,
  ) {}

  /**
   * I5 slice 9 (PAY-09, OQ-08, migration 0080): the convenience fees payers bore on the online payments captured on the
   * property-local day (posted_at in the zone), whatever their state since (a reversal moves our books only, PAY-13 is R1).
   */
  async dayConvenienceFees(date: LocalDate, timeZone: string): Promise<{ count: number; amountMinor: bigint }> {
    const { rows } = await this.client.query<{ n: number; total: bigint }>(
      `SELECT count(*)::int AS n, COALESCE(sum(convenience_fee_minor), 0)::bigint AS total
         FROM receivables.payment
        WHERE tenant_id = $1 AND property_id = $2 AND deleted_at IS NULL AND convenience_fee_minor > 0
          AND posted_at >= ($3::date)::timestamp AT TIME ZONE $4
          AND posted_at < ($3::date + 1)::timestamp AT TIME ZONE $4`,
      [this.tenantId, this.propertyId, date, timeZone],
    );
    return { count: rows[0]?.n ?? 0, amountMinor: BigInt(rows[0]?.total ?? 0n) };
  }

  async dayFacts(date: LocalDate, timeZone: string): Promise<CollectionPaymentFact[]> {
    const { rows } = await this.client.query<FactDbRow>(
      `WITH bounds AS (
         SELECT ($3::date)::timestamp AT TIME ZONE $4::text AS day_start,
                ($3::date + 1)::timestamp AT TIME ZONE $4::text AS day_end
       ), candidates AS (
         SELECT r.payment_id AS id FROM receivables.receipt r
          WHERE r.tenant_id = $1 AND r.property_id = $2 AND r.deleted_at IS NULL AND r.issue_date = $3::date
         UNION
         SELECT r.payment_id FROM receivables.receipt r
          WHERE r.tenant_id = $1 AND r.property_id = $2 AND r.deleted_at IS NULL AND r.cancelled_on = $3::date
         UNION
         -- Cancelled before 0078 (no stored day): the ledger day, else the instant in the property zone. 0078's check keeps
         -- this set from growing.
         SELECT r.payment_id FROM receivables.receipt r
          WHERE r.tenant_id = $1 AND r.property_id = $2 AND r.deleted_at IS NULL
            AND r.state = 'cancelled' AND r.cancelled_on IS NULL
            AND coalesce(
                  (SELECT min(l.business_date) FROM receivables.ledger_entry l
                    WHERE l.tenant_id = r.tenant_id AND l.property_id = r.property_id AND l.ref_type = 'payment'
                      AND l.ref_id = r.payment_id AND l.entry_type IN ('payment_reversed', 'cheque_bounced')),
                  (r.cancelled_at AT TIME ZONE $4::text)::date) = $3::date
         UNION
         -- OQ-169: waited for confirmation, recorded before the day's end, still waiting or decided no earlier than a day
         -- before the day's start (a superset; the domain decides "waiting at the day's end").
         SELECT p.id FROM receivables.payment p, bounds b
          WHERE p.tenant_id = $1 AND p.property_id = $2 AND p.deleted_at IS NULL AND p.created_at < b.day_end
            AND EXISTS (SELECT 1 FROM receivables.payment_approval a
                         WHERE a.tenant_id = p.tenant_id AND a.property_id = p.property_id AND a.payment_id = p.id
                           AND a.kind IN ('cash_limit', 'backdate')
                           AND (a.decided_at IS NULL OR a.decided_at >= b.day_start - interval '1 day'))
            AND (p.state = 'pending_confirmation' OR p.posted_at IS NULL OR p.posted_at >= b.day_start - interval '1 day')
       )
       SELECT p.id, p.channel, p.mode, p.state, p.amount_minor, p.recorded_by,
              CASE WHEN w.waited THEN p.created_at END AS pending_since,
              w.rejected_at,
              to_char(r.issue_date, 'YYYY-MM-DD') AS issue_date,
              to_char(
                CASE WHEN r.state = 'cancelled' THEN coalesce(
                  r.cancelled_on,
                  (SELECT min(l.business_date) FROM receivables.ledger_entry l
                    WHERE l.tenant_id = r.tenant_id AND l.property_id = r.property_id AND l.ref_type = 'payment'
                      AND l.ref_id = r.payment_id AND l.entry_type IN ('payment_reversed', 'cheque_bounced')),
                  (r.cancelled_at AT TIME ZONE $4::text)::date) END,
                'YYYY-MM-DD') AS cancelled_on
         FROM candidates c
         JOIN receivables.payment p ON p.id = c.id AND p.tenant_id = $1 AND p.property_id = $2 AND p.deleted_at IS NULL
         LEFT JOIN receivables.receipt r
           ON r.payment_id = p.id AND r.tenant_id = p.tenant_id AND r.property_id = p.property_id AND r.deleted_at IS NULL
         LEFT JOIN LATERAL (
           SELECT true AS waited, min(a.decided_at) FILTER (WHERE a.decision = 'rejected') AS rejected_at
             FROM receivables.payment_approval a
            WHERE a.tenant_id = p.tenant_id AND a.property_id = p.property_id AND a.payment_id = p.id
              AND a.kind IN ('cash_limit', 'backdate')
           HAVING count(*) > 0
         ) w ON true
        ORDER BY p.id`,
      [this.tenantId, this.propertyId, date, timeZone],
    );
    return rows.map((r) => ({
      paymentId: r.id,
      channel: r.channel,
      mode: r.mode,
      state: r.state,
      amountMinor: BigInt(r.amount_minor),
      recordedBy: r.recorded_by,
      pendingSince: r.pending_since,
      rejectedAt: r.rejected_at,
      receipt:
        r.issue_date === null
          ? null
          : { issueDate: r.issue_date as LocalDate, cancelledOn: r.cancelled_on as LocalDate | null },
    }));
  }
}
