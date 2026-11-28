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
  created_at: Date;
  issue_date: string | null;
  cancelled_at: Date | null;
}

/**
 * I5 slice 7 (PAY-10, OQ-99, BR-MNY-06; migration 0077): the payments that may figure in one property-local day's collection
 * summary, in one statement on the transaction's own connection, naming the tenant and the property beside RLS (ADR-0004).
 * The day's instants are the property day in its zone (`date::timestamp AT TIME ZONE zone`), never the database day. Three
 * candidate sets: receipts issued on the day (the posting day, ADR-0015 E), receipts cancelled within the day, payments
 * waiting for confirmation recorded within the day. The domain applies the rule to what this returns.
 */
export class PgCollectionsReader implements CollectionsReader {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly propertyId: string,
  ) {}

  async dayFacts(date: LocalDate, timeZone: string): Promise<CollectionPaymentFact[]> {
    const { rows } = await this.client.query<FactDbRow>(
      `WITH bounds AS (
         SELECT ($3::date)::timestamp AT TIME ZONE $4::text AS day_start,
                ($3::date + 1)::timestamp AT TIME ZONE $4::text AS day_end
       ), candidates AS (
         SELECT r.payment_id AS id FROM receivables.receipt r
          WHERE r.tenant_id = $1 AND r.property_id = $2 AND r.deleted_at IS NULL AND r.issue_date = $3::date
         UNION
         SELECT r.payment_id FROM receivables.receipt r, bounds b
          WHERE r.tenant_id = $1 AND r.property_id = $2 AND r.deleted_at IS NULL
            AND r.cancelled_at >= b.day_start AND r.cancelled_at < b.day_end
         UNION
         SELECT p.id FROM receivables.payment p, bounds b
          WHERE p.tenant_id = $1 AND p.property_id = $2 AND p.deleted_at IS NULL AND p.state = 'pending_confirmation'
            AND p.created_at >= b.day_start AND p.created_at < b.day_end
       )
       SELECT p.id, p.channel, p.mode, p.state, p.amount_minor, p.recorded_by, p.created_at,
              r.issue_date::text AS issue_date, r.cancelled_at
         FROM candidates c
         JOIN receivables.payment p ON p.id = c.id AND p.tenant_id = $1 AND p.property_id = $2 AND p.deleted_at IS NULL
         LEFT JOIN receivables.receipt r
           ON r.payment_id = p.id AND r.tenant_id = p.tenant_id AND r.property_id = p.property_id AND r.deleted_at IS NULL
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
      recordedAt: r.created_at,
      receipt: r.issue_date === null ? null : { issueDate: r.issue_date as LocalDate, cancelledAt: r.cancelled_at },
    }));
  }
}
