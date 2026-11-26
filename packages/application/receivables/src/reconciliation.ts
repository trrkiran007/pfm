import type { Actor, IdGenerator, Clock, LocalDate } from '@propsquare/shared-kernel';
import { auditBy, SYSTEM_ACTOR_ID, type RequestMeta } from '@propsquare/application-kernel';
import { localDateInZone } from '@propsquare/shared-kernel';
import {
  balanceFinding,
  expectedReceiptState,
  paymentMoneyInEffect,
  recomputeLedger,
  seriesFindings,
  type PaymentState,
} from '@propsquare/domain-receivables';
import type { PropertyDirectory, ReceivablesTx, ReceivablesUnitOfWork, ReconciliationFinding } from './ports';

/** The alert sink of the reconciliation (NFR-13): the name and ids and counts only, never a personal value. */
export interface ReconciliationAlertSink {
  alert(name: string, attrs: Record<string, string | number>): void;
}

export interface ReconciliationDeps {
  readonly uow: ReceivablesUnitOfWork;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly properties: PropertyDirectory;
  readonly alerts: ReconciliationAlertSink;
}

export interface PropertyReconciliation {
  readonly propertyId: string;
  /** The findings written by this check (a repeated finding of the day is not counted again). */
  readonly findings: number;
}

/** Alert names (NFR-13): a mismatch of the ledger or the runs, and a number-series gap or next-number error. */
export const RECONCILIATION_MISMATCH_ALERT = 'receivables_reconciliation_mismatch';
export const NUMBER_SERIES_GAP_ALERT = 'receivables_number_series_gap';

const SERIES_KINDS = new Set(['series_gap', 'series_duplicate', 'series_next_number']);

/**
 * I4 slice 6 (R-01, BR-MNY-04, BR-MNY-05, CLAUDE.md section 7): the nightly reconciliation of a property. It recomputes every
 * account from its ledger with the shared domain recomputation, compares invoice settlements with the credit applied, checks
 * each number series for gaps, duplicates and the next number, and reconciles the run counters. Every mismatch is written as
 * one append-only finding and alerts; nothing is corrected. The check reads one transaction and writes its findings in another.
 */
export class InvoiceReconciliation {
  constructor(private readonly d: ReconciliationDeps) {}

  /**
   * The tenant job: each property of the tenant with billing set up, checked in turn (M3). A property that fails does not stop
   * the others; the job throws one aggregate error at the end, with the property ids only.
   */
  async checkTenant(tenantId: string, requestId: string): Promise<PropertyReconciliation[]> {
    const out: PropertyReconciliation[] = [];
    const failed: string[] = [];
    for (const propertyId of await this.d.uow.billingPropertyIds(tenantId)) {
      try {
        out.push({ propertyId, findings: await this.checkProperty(tenantId, propertyId, requestId) });
      } catch {
        failed.push(propertyId);
      }
    }
    if (failed.length > 0)
      throw new Error(
        `reconciliation of tenant ${tenantId} did not complete for ${failed.length} propert${failed.length === 1 ? 'y' : 'ies'}: ${failed.join(', ')}`,
      );
    return out;
  }

  /**
   * One property's check. Each finding written gets one system audit row in the same transaction (ADM-01, CLAUDE.md
   * section 11: a finding is a write). The alert is raised for every finding of the day, not only for the new inserts, so a
   * crash after the commit cannot lose it (a repeat check raises it again and writes nothing).
   */
  async checkProperty(tenantId: string, propertyId: string, requestId: string): Promise<number> {
    const property = await this.d.properties.find(tenantId, propertyId);
    if (!property) return 0;
    const checkDate: LocalDate = localDateInZone(this.d.clock.now(), property.timezone);
    const found = await this.d.uow.snapshot({ tenantId, propertyId }, (tx) => findingsOf(tx));
    const actor = systemActorOf(tenantId, propertyId);
    const meta: RequestMeta = { requestId, ip: null, userAgent: null };
    let inserted = 0;
    await this.d.uow.run({ tenantId, propertyId }, async (tx) => {
      for (const f of found) {
        const id = await tx.findings.insert(checkDate, f);
        if (id === null) continue;
        inserted += 1;
        await tx.audit.record({
          action: 'receivables.reconciliation-finding.recorded',
          entityType: 'reconciliation_finding',
          entityId: id,
          tenantId,
          propertyId,
          ...auditBy(actor, meta),
          before: null,
          after: {
            kind: f.kind,
            subjectKind: f.subjectKind,
            subjectId: f.subjectId,
            expected: f.expected,
            actual: f.actual,
          },
        });
      }
    });
    // M1: one alert per number series per check, however many findings it has; a ledger or run finding alerts on its own.
    const seriesAlerted = new Set<string>();
    for (const f of found) {
      const attrs = { tenantId, propertyId, kind: f.kind, subjectId: f.subjectId };
      if (SERIES_KINDS.has(f.kind)) {
        if (seriesAlerted.has(f.subjectId)) continue;
        seriesAlerted.add(f.subjectId);
        this.d.alerts.alert(NUMBER_SERIES_GAP_ALERT, attrs);
        continue;
      }
      this.d.alerts.alert(RECONCILIATION_MISMATCH_ALERT, attrs);
    }
    return inserted;
  }
}

/** The system actor of the nightly check: no person performs it, so its audit rows carry the `system` kind. */
function systemActorOf(tenantId: string, propertyId: string): Actor {
  return {
    userId: SYSTEM_ACTOR_ID,
    sessionId: SYSTEM_ACTOR_ID,
    isPlatformAdmin: false,
    activeTenantId: tenantId,
    activePropertyId: propertyId,
    grants: [{ role: 'TENANT_ADMIN', tenantId, propertyId: null }],
  };
}

/** The findings of one property's stored facts; pure over what the reader returns. */
async function findingsOf(tx: ReceivablesTx): Promise<ReconciliationFinding[]> {
  const reader = tx.reconciliation;
  const out: ReconciliationFinding[] = [];

  const accounts = await reader.accounts();
  const ledger = await reader.ledgerRows();
  const byAccount = new Map<string, typeof ledger>();
  for (const row of ledger) {
    const rows = byAccount.get(row.accountId);
    if (rows) rows.push(row);
    else byAccount.set(row.accountId, [row]);
  }
  for (const account of accounts) {
    const rows = byAccount.get(account.id) ?? [];
    const recomputed = recomputeLedger(
      rows.map((r) => ({ balanceDelta: r.balanceDelta, advanceDelta: r.advanceDelta })),
    );
    if (!recomputed.ok) {
      out.push({
        kind: 'balance_mismatch',
        subjectKind: 'billable_account',
        subjectId: account.id,
        expected: 'ledger_invalid',
        actual: account.balanceMinor.toString(),
      });
      continue;
    }
    const dues = balanceFinding(account.balanceMinor, recomputed.value.balance);
    if (dues)
      out.push({
        kind: 'balance_mismatch',
        subjectKind: 'billable_account',
        subjectId: account.id,
        expected: dues.expected,
        actual: dues.actual,
      });
    const advance = balanceFinding(account.advanceBalanceMinor, recomputed.value.advance);
    if (advance)
      out.push({
        kind: 'advance_mismatch',
        subjectKind: 'billable_account',
        subjectId: account.id,
        expected: advance.expected,
        actual: advance.actual,
      });
  }

  for (const invoice of await reader.invoices())
    if (invoice.amountPaidMinor !== invoice.appliedMinor)
      out.push({
        kind: 'amount_paid_mismatch',
        subjectKind: 'invoice',
        subjectId: invoice.id,
        expected: invoice.appliedMinor.toString(),
        actual: invoice.amountPaidMinor.toString(),
      });

  for (const series of await reader.series())
    for (const f of seriesFindings(series.numbers, series.nextNumber, series.startNumber)) {
      const { expected, actual } = describeSeries(f);
      out.push({ kind: f.kind, subjectKind: 'number_series', subjectId: series.id, expected, actual });
    }

  // Architect m4 (F9, BR-MNY-04, BR-PAY-08): a posted payment's effective allocations plus its overpayment lot equal its
  // amount, and exactly the posted payments have one receipt (none while waiting or once rejected).
  // I5 slice 3 (OQ-05, PAY-05): a cheque whose money is not in effect (received or deposited with credit on receipt off, or
  // bounced) holds no effective allocation and no live lot, so its expected sum is zero.
  for (const payment of await reader.payments()) {
    const inEffect = paymentMoneyInEffect({
      mode: payment.mode ?? 'cash',
      state: payment.state as PaymentState,
      posted: payment.posted,
      creditOnReceipt: payment.creditOnReceipt ?? null,
    });
    const expectedMinor = inEffect ? payment.amountMinor : 0n;
    if (payment.posted && payment.allocatedMinor + payment.advanceMinor !== expectedMinor)
      out.push({
        kind: 'payment_allocation_mismatch',
        subjectKind: 'payment',
        subjectId: payment.id,
        expected: expectedMinor.toString(),
        actual: (payment.allocatedMinor + payment.advanceMinor).toString(),
      });
    const receipts = payment.posted ? 1 : 0;
    if (payment.receipts !== receipts)
      out.push({
        kind: 'payment_receipt_mismatch',
        subjectKind: 'payment',
        subjectId: payment.id,
        expected: String(receipts),
        actual: String(payment.receipts),
      });
    // Architect m4 (fix pass, OQ-06): the receipt is in the state the payment's state implies (provisional while a cheque is
    // received or deposited, issued once cleared or posted, cancelled once bounced).
    const receiptState = expectedReceiptState({ mode: payment.mode ?? 'cash', state: payment.state as PaymentState });
    if (
      receiptState &&
      payment.receiptState !== undefined &&
      payment.receipts === 1 &&
      payment.receiptState !== receiptState
    )
      out.push({
        kind: 'payment_receipt_state_mismatch',
        subjectKind: 'payment',
        subjectId: payment.id,
        expected: receiptState,
        actual: payment.receiptState ?? 'absent',
      });
    // Architect m4 (OQ-05): live provisional allocations exist only while a cheque with credit on receipt off waits to clear;
    // after a clearance or a bounce (or for any other payment) they net to zero.
    const holds =
      (payment.mode ?? 'cash') === 'cheque' &&
      (payment.state === 'received' || payment.state === 'deposited') &&
      payment.creditOnReceipt === false;
    const provisional = payment.liveProvisionalMinor ?? 0n;
    if (!holds && provisional !== 0n)
      out.push({
        kind: 'payment_provisional_mismatch',
        subjectKind: 'payment',
        subjectId: payment.id,
        expected: '0',
        actual: provisional.toString(),
      });
  }

  for (const run of await reader.runs()) {
    if (run.state !== 'posted') continue;
    if (run.postedCount !== run.invoiceCount)
      out.push({
        kind: 'run_count_mismatch',
        subjectKind: 'invoice_run',
        subjectId: run.id,
        expected: String(run.invoiceCount),
        actual: String(run.postedCount),
      });
    if (run.postedTotalMinor !== run.invoiceTotalMinor)
      out.push({
        kind: 'run_total_mismatch',
        subjectKind: 'invoice_run',
        subjectId: run.id,
        expected: run.invoiceTotalMinor.toString(),
        actual: run.postedTotalMinor.toString(),
      });
  }
  return out;
}

function describeSeries(f: ReturnType<typeof seriesFindings>[number]): { expected: string; actual: string } {
  switch (f.kind) {
    case 'series_gap':
      return { expected: f.through === undefined ? String(f.missing) : `${f.missing}-${f.through}`, actual: 'absent' };
    case 'series_duplicate':
      return { expected: 'unique', actual: String(f.sequenceNo) };
    case 'series_next_number':
      return { expected: String(f.expected), actual: String(f.actual) };
  }
}
